# Data Plan

User-entered data (trades, reviews, manual quotes, settings) lives in the
artifact database. The only external data is the symbol lookup added
2026-12-23, fetched on demand by server actions (nothing persisted except
what the user saves into a form):

- Symbol search (primary): Eastmoney suggest API
  `https://searchapi.eastmoney.com/api/suggest/get` — free, no key (public
  web token), supports code / Chinese name / pinyin initials / English name.
  Filtered to tradable A-share (incl. ETFs/funds, BSE), HK, and US listings.
- Symbol search (fallback): Yahoo Finance
  `https://query1.finance.yahoo.com/v1/finance/search` — free, no key.
- Latest price / daily change: Sina Finance
  `https://hq.sinajs.cn/list=...` (GBK) batch quotes; fallback Yahoo chart
  `https://query1.finance.yahoo.com/v8/finance/chart/<symbol>`.
- HK lot size: Eastmoney HK F10 company profile
  `https://emweb.securities.eastmoney.com/PC_HKF10/CompanyProfile/PageAjax`
  (`zxjydw` = minimum trading unit).

All endpoints were connectivity-tested live on 2026-12-23 （腾讯→00700.HK
lot 100, 515450/红利低波→A-share ETFs, VOO→US/USD/lot 1). Eastmoney push2
and Tencent qt.gtimg.cn were unreachable from this environment and are not
used. On any source failure the UI degrades to manual entry and never
fabricates a price or lot size; the source is labeled in the UI.

Auto-refresh (2026-12-23): `refreshQuotes` action batch-fetches all open
holdings from the same Sina/Yahoo sources and persists snapshots (price,
daily change %, source, timestamp) in the `quotes` table. The client polls
every 30s while any holding's market is in regular session, every 5 min
otherwise, pausing in background; a scheduled job triggers the same action
every 5 min and the action itself downgrades off-hours (skips when snapshots
are <25 min old). Manually set prices are flagged `is_manual` and never
overwritten by auto-refresh.

Symbol search speed rework (2026-12-23, user reported "正在查询" too slow;
measured Eastmoney suggest 1.5–4.3s serially followed by Sina quotes
0.6–1.3s + 300ms debounce): client now matches instantly against a local
index (user's historical symbols + recently picked in localStorage +
built-in common ETFs/leaders, case-insensitive); candidates appear only
after the user starts typing (2026-12-28: no recent/common list on drawer
open or focus, clearing the input collapses the panel); remote search
runs after 150ms debounce across all
three markets regardless of the form's selected market. Server races
Tencent smartbox `https://smartbox.gtimg.cn/s3/?q=...&t=all` (measured
0.8–1.3s, Chinese name/pinyin/code, A/HK/US; filters warrants, RMB
counter, OTC pink sheets, indices/funds), Eastmoney suggest (2s cap),
and Yahoo search (1.5s cap) in parallel — first non-empty wins with a
400ms grace to merge higher-priority sources, 2s deadline, results
cached server-side 15 min (late sources enrich the cache). Candidates
return before prices; `getCandidateQuotes`/`getQuote` fill price, daily
change, and HK lot size asynchronously (Sina batch 1.5s cap, Yahoo
fallback, 20s quote cache, HK lot size cached). Picking a candidate
before its price arrives backfills the price field without overwriting
manual edits.

Trading plans (2026-12-24): user-authored per-symbol plans (market+symbol)
stored in the `plans` table — position cap (amount/shares/% of capital),
take-profit tiers, dip-buy ladder steps (with executed marks), stop-loss
rules, and holding rationale. No values are prefilled or suggested; the
detail sheet compares the plan against the same auto-refreshed quotes.
Plans survive closing a position and reattach on rebuy. Swipe-to-delete
(reviews + trade records) deletes optimistically with an undo toast that
re-inserts the row.

Plan execution merge (2026-12-24): plan detail split into 减仓计划 (top) /
现价·成本 reference line / 加仓计划 (bottom), stop-loss at the bottom of
the reduce section. Each step has one primary action 执行这档 opening a
prefilled execution sheet; `executePlanStep` inserts the trade and marks
the step executed with the linked trade id + actual price/shares snapshot
in the step JSON (backward-compatible defaults, existing plans preserved).
Secondary actions (mark-only, undo with optional linked-trade deletion,
edit step, delete step) live in the step's ... menu.

Email alerts (2026-12-24): after every `refreshQuotes` (page polling and
the 5-minute scheduled job, so it works with the page closed) the server
checks active plans against latest quotes — add step price ≤ trigger,
reduce step price ≥ target, stop price ≤ stop — and emails the owner via
their own SMTP mailbox (privileged `sendSmtpEmail` raw TLS socket, same
proven pattern as the data-analysis console; STARTTLS required on
non-SSL ports, private/loopback hosts rejected). One email per symbol per
check merging simultaneous steps; a step alerts once, re-arms after price
moves 0.5% back across the trigger, retries failures up to 3 times, and
can be reset manually. Global + per-plan switches default on. Config
(recipient, SMTP host/port/encryption, sender account) lives in settings;
the authorization code is stored separately server-side
(`emailAlertSecret`), never returned to the client. Send log (last 50) in
settings. No email config is pre-seeded; the user fills their own.
SMTP egress may require enabling email_smtp under Muse Settings →
Permissions → Direct network protocols; connection errors say so.

Auto review (2026-12-24): review tab segmented 自动复盘 / 我的笔记.
Auto review is computed client-side from actual trades (moving-average
cost, currencies separate): realized P&L overview, win rate, P&L ratio,
profit factor, avg/max win/loss per market, avg holding days (buy-time
weighted), restrained factual insights, open-position floating P&L kept
separate, a buy/sell calendar with daily realized P&L, profit/buy detail
lists with filters/sorting (tap to edit the trade), and rankings by
symbol/strategy/month/market.

One-sentence trade entry (2026-12-24): the trade drawer and records tab
offer "AI记一笔" — free-text like 「买入515450 10万，单价1.512」 is
parsed locally in the client (direction, symbol via the existing local
index, amount vs shares vs lots with whole-lot rounding, price, date,
fee, strategy/emotion/reason; multi-trade split on semicolons/newlines)
and shown as an editable preview before saving through the existing
addTrade action. Symbols outside the local index reuse searchSymbols;
a missing price is prefilled from getQuote and labeled as a current-price
estimate. Ambiguous symbols/amounts are surfaced for the user to pick,
never silently guessed; nothing is saved without confirmation, and a
save can be undone. No new external source or stored data.

Investment profile + stock principles (2026-12-24): each symbol (market+symbol)
has a user-authored profile in the `symbol_profiles` table — one of six
categories （缓慢增长型/稳定增长型/快速增长型/周期性/困境反转型/资产富余型）
plus five questions （买的是什么/为什么买/靠什么赚钱 as text, 增长快不快 as
快/稳/慢/周期波动 + optional note, 懂不懂这个生意 as 懂/半懂/不懂 with a
warning when 不懂）. Shown at the top of the holding detail sheet (above the
reduce/add plan, also when no plan exists), category badge on holding rows
（未分类 faint chip when unset). Profiles survive closing a position and
reattach on rebuy; nothing is prefilled or auto-classified — the user fills
each one. The user's 股票准则 (three rules + the "十倍股" quote, typo
「东。那你」 shown as 「东西，那里」) renders as a collapsible navy card,
expanded by default, at the top of the guide tab only (removed from the
holdings tab on 2026-12-24 at the user's request).
No new external source.

Symbol detail page (2026-12-24, layout modeled on the user's 同花顺
个股盈亏 screenshot, own navy/red-green styling): prev/next holding switch
in the header; 盈亏总览 （浮动盈亏 + 建仓日–至今， 当日盈亏参考 =
股数×（现价−昨收） with 昨收 now stored on quotes from Sina/Yahoo,
持股天数含建仓日， 实现盈亏， 交易税费累计， 个股仓位 = 市值÷同市场
全部持仓市值， 分红收益， 总收益 = 浮动+实现+分红）; one-line symbol
note stored on `symbol_profiles.note`; investment profile; 查看BS点
toggle plotting daily closes since first buy (A-share Sina daily K
`money.finance.sina.com.cn/.../CN_MarketData.getKLineData` primary,
Yahoo chart fallback; HK/US Yahoo chart — both connectivity-tested
2026-12-24) with B/S markers, degrading to a trade-point timeline when
daily data is unavailable; per-symbol trade list labeled
建仓/买入/卖出/清仓 with optional 建清仓周期 grouping and per-cycle
P&L subtotals, tap to edit; existing reduce/add plan below. Dividends
are user-recorded rows in the `dividends` table (date+amount+note),
none pre-seeded. Trade drawer: AI记一笔/手动填写 segmented toggle,
AI mode shows only the one-sentence input + editable preview cards
(no manual form fields), manual mode shows the original form,
editing an existing trade always uses the form.

Detail sheet IA rework (2026-12-24): symbol detail split into sticky
segmented tabs 盈亏/画像/计划/记录 (default 盈亏， tab kept when switching
holdings, reset on close); header drops the duplicated unrealized P&L cell
for 当日盈亏 and compresses the position-cap progress to one line (full cap
detail moved into the plan tab); P&L caliber note moved behind an ⓘ popover;
edit-plan footer only on the plan tab. 股票准则 card (guide tab only)
redesigned as a light ivory editorial card (serif + champagne gold,
壹/贰/叁 numerals) to contrast with the navy market cards. No new source.

Detail tabs trimmed to three (2026-12-24, user request): 记录 tab removed;
tabs are now 盈亏/画像/计划. The 盈亏 tab follows the user's 同花顺
screenshot structure in full — 浮动盈亏（建仓日–至今）+ 当日盈亏参考，
two-column metrics （持股天数/实现盈亏、交易税费/个股仓位、分红收益/总收益，
记分红 entry kept), note row, 查看BS点 switch, then the per-symbol
交易记录 section (建清仓周期 grouping, cycle subtotals, tap to edit)
merged in below with 添加笔记 at the bottom. 画像/计划 tabs unchanged;
tab kept when switching holdings. No new source.

Profile tab redesign (2026-12-24): one-screen ivory + champagne-gold card
set, deliberately distinct from the navy header/tab bar (no navy buttons
or selected states inside the profile tab). Overview card with serif
category name, hint, and a completeness ring (x/6); 更换 expands a 3×2
category grid (gold-border pale-gold selected). Three text questions as
compact horizontal cards with gold 壹/贰/叁 numerals, empty state shows
guide + 去写， tap to edit in place. 增长快不快 as a four-stop scale
（慢-稳-周期波动-快， gold dot) with optional one-line note; 懂不懂 as
three muted red/amber/green segments side by side, 不懂 keeps the
warning line. Existing profile data preserved and echoed. No new source.

Symbol detail fullscreen (2026-12-24): tapping a holding opens a
full-viewport page (no backdrop, no drawer radius/handle, nothing of the
list showing through); navy header + tab bar stay pinned, content scrolls
as one page. Opening locks body scroll so closing restores the list's
scroll position; a history entry is pushed so back gesture/browser back
closes the detail first. Holding switch and tab retention unchanged;
secondary sheets (edit plan steps, dividends inline, edit trade) still
open as bottom drawers above it. No new source.

One-screen P&L tab (2026-12-24, user request, modeled on their 同花顺
screenshot): 「查看BS点」 row and its chart removed from the detail page
(the `getDailyCloses` action stays for querying daily closes). The navy
header compressed to ~130px (name/code/badges line, price + 持仓/市值/
成本/当日 two-column small stats, position-cap as one line without the
progress bar), tab bar ~40px, P&L overview tightened (记一笔分红 inline
in the dividend metric row), note row ~36px, trade rows two lines each
（标签+日期+已实现 / 价格×数量·金额·税费）, cycle subtotal one line.
Trades beyond 6 collapse to the latest 6 with 展开全部 (expanded list
scrolls inside the records section). Target: 390×844 shows header + tabs
+ P&L metrics + note + at least 3 trades + 添加笔记 without scrolling.
No new source.

Detail P&L visual polish + long-list scrolling (2026-12-24, user said the
one-screen page looked ugly, then sent a 同花顺 multi-record screenshot):
header right stats rebuilt as an aligned 2×2 grid (faint labels, mono
right-aligned values, hairline column divider), gold hairline under the
navy header; P&L and trades cards unified into the profile tab's warm
ivory + champagne-gold card language (serif mini-title + English eyebrow,
hairline metric rows); note entry kept in one place only (duplicate at
the records bottom removed); 建清仓周期 switch shrunk to champagne gold;
cycle subtotal pale-gold; trade rows two aligned columns （价格×数量 /
金额·税费） with a small pencil instead of repeated 编辑 text. The
">6 trades collapse + inner scroll" logic is removed: all records render
continuously and the whole detail page scrolls naturally — the navy
header scrolls away entirely (no slim sticky bar), only the
盈亏/画像/计划 tab bar sticks to the top; scrolling back up restores the
header and the one-screen view for few trades. No new source.

Note entry compacted + principles card recolor (2026-12-24): symbol detail
colors unchanged; empty note no longer takes its own row — a small gold
「＋笔记」 capsule sits in the trades header row beside the 建清仓周期
switch (same row height), opening the original note editor; an existing
note shows as one ~28px truncated line under the P&L card, tap to edit.
Guide-tab 股票准则 card recolored from warm ivory to the page palette:
white card, navy serif title/numerals, blue-grey hairlines/eyebrow, navy-grey
italic quote; structure (PRINCIPLES eyebrow, three rules, quote, collapse)
unchanged. No new source.

Color revert + records hierarchy (2026-12-24, user request): all warm
ivory/champagne-gold styling introduced in the detail/profile polish is
reverted to the original white/grey/deep-navy palette — P&L and trades
cards white with grey hairlines and navy titles, cycle subtotal / 记一笔 /
＋笔记 capsules / 计划加仓 badge / 建清仓周期 switch / pencil / category
badge (incl. holding-row chip and plan progress bar) navy/grey, profile
tab cards and buttons white/grey with navy selected state （半懂 segment
navy tint instead of amber; 不懂 red / 懂 green kept). Layout optimizations
kept (header 2×2, one-screen, note capsule, continuous scroll, principles
white/navy). No yellow/ivory hex remains in App.tsx. Records tab hierarchy:
search + one-line segmented filters （市场 + 买卖， navy selected, no
clipping), compact AI记一笔/记一笔 header buttons, sticky date group
headers (date + weekday + count + daily net cash per currency, sell
positive / buy negative incl. fees), rows with buy/sell color badge, bold
truncated name + code·market, right-aligned mono amount (sells show
realized P&L from moving-average cost), price × quantity · fee subline,
strategy/emotion chips on one line, one-line truncated reason, pencil
top-right, swipe-delete kept. No new source.

P&L card restored to pre-polish style (2026-12-24, user screenshot): the
symbol-detail 浮动盈亏/当日盈亏参考 card is plain white with a light-grey
1px border and ~16px radius, black bold labels, red/green large numbers,
one hairline above the two-column metrics — no navy serif title, English
eyebrow, top line, gradient, or vertical divider. Other detail areas
unchanged. No new source.

Trade-record three-line grid (2026-12-24, user 同花顺 screenshot): detail
P&L tab records and main records rows share TradeGridLines — line 1
colored 买入/建仓/卖出/清仓 + date (detail) or symbol name (main) +
strategy small text + edit pencil, realized P&L red/green at right on
sells only; line 2 价格/金额, line 3 数量 (negative on sells)/费用·税费
+ chevron, grey labels, mono right-aligned values, hairline separators.
Own colors kept (buy red, sell green). No new source.

Card top blue line removed (2026-12-24, user request): the 2px navy
gradient line at the top of the symbol-detail 交易记录 card and the
画像 overview card is gone (CardTopLine component deleted); the shared
plainCardCls is now flat white surface + light-grey hairline border
(no gradient, no blue-tinted shadow), so all profile cards match.
Plan tab cards had no such line. No other color/layout change.

Detail scale up (2026-12-24, user said overall looks small): symbol detail
typography and card scale raised ~8–12% — header name/price/right 2×2,
tab labels, profile category/questions/buttons/growth scale/understand
pills, P&L labels/metrics, trade three-line grid (shared with main
records), plan tab text; body small text ≥13px, labels ≥12px (growth
scale labels 12px), paddings/row gaps and tap targets increased.
Colors and layout structure unchanged; profile still one screen, P&L
with 3 trades still one screen. No new source.

P&L tab size reverted (2026-12-24, user request with pre-scale screenshot):
the symbol-detail 盈亏 tab returns to its pre-scale-up size — P&L card
(labels, big numbers, six metrics, 记一笔） and trades card (title row,
cycle bar, three-line grid via a new `compact` variant of TradeGridLines,
＋笔记 capsule) shrink back ~10% in type, padding, and row spacing.
Profile tab keeps the enlarged size; header and tab bar unchanged;
main records tab keeps the enlarged grid. Colors/layout unchanged.
No new source.

Realized P&L detail page (2026-12-24, user request): the auto-review
「已实现盈亏」navy card is now fully tappable (「查看明细 ›」 hint) and opens
a fullscreen detail page — three-market header rows (zero markets shown,
tap a row to filter), sticky market filter pills （全部/A股/港股/美股）,
summary metrics per market （胜率/盈亏比/利润因子/平均盈利/平均亏损/
平均持仓/最大单笔盈利/最大单笔亏损/平仓笔数， — when the sample is
insufficient, currencies never merged), cumulative realized step curve by
sell date (per-currency small charts when 全部）, monthly subtotals per
currency, and per-close detail rows in the three-line grid （卖价/平均成本、
数量/成交额、费用/收益率·持仓天数） sortable by date or P&L. Tapping a
close stacks the existing symbol detail P&L page above it; closing layers
returns to the realized list, then to auto-review at the original scroll
position (body scroll lock + history entries, back gesture closes one
layer at a time). Same moving-average-cost caliber as auto review; no new
external source or stored data. Colors unchanged (navy/white/grey,
red-up/green-down).

Auto-review market metrics card removed (2026-12-24, user request): the white
per-market metrics card below the navy 已实现盈亏 card (盈亏比/利润因子/
平均盈利/平均亏损/最大单笔/洞察句 for all three markets) is removed from the
auto-review tab; those metrics remain in the realized P&L detail page.
Navy card, floating P&L, calendar, profit details, and rankings unchanged.
No new source.

Rename to 已清仓盈亏 (2026-12-24, user request): auto-review navy card
title, its fullscreen detail page title / cumulative curve / monthly
subtotal aria copy, and the 未平仓 note （不计入已清仓） renamed from
已实现盈亏. Copy only — calculation caliber unchanged (per-sell
moving-average cost). Symbol-detail 实现盈亏 metric unchanged.

Closed-P&L detail additions (2026-12-24, user: existing modules unchanged,
add reference features): rename 已实现盈亏→已清仓盈亏 stands; detail page
structure and per-sell moving-average caliber unchanged. Added on top:
time-range filter （本月/近三月/近半年/今年/全部/自定义， by sell date,
default 全部）, summary supplement （成功率/清仓次数=卖出平仓笔数/平均持股
天数/交易股票数）, stock heatmap (treemap by |P&L|, red profit/green loss)
and P&L ranking （盈利榜/亏损榜， sortable by amount/return) as alternate
views beside the default detail list, and 同期大盘 per row. Benchmark
index daily closes via new `getBenchmarkCloses` action, connectivity-tested
2026-12-24: A股沪深300 Sina
`https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=sh000300&scale=240&ma=no&datalen=5`,
港股恒生指数 Tencent
`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=hkHSI,day,2026-12-01,2026-12-24,320,qfq`,
美股标普500 Sina
`https://stock.finance.sina.com.cn/usstock/api/jsonp.php/var/US_MinKService.getDailyK?symbol=.INX`
(630KB full history, cached 10 min server-side); Yahoo
`https://query1.finance.yahoo.com/v8/finance/chart/%5EHSI?range=5d&interval=1d`
returned 429 at test time and is fallback only (000300.SS/^HSI/^GSPC).
同期大盘 = index close change from approx. buy date (sell date minus
weighted hold days) to sell date; unavailable shows —, never fabricated.

Closed-cycle caliber correction (2026-12-24, user request): 已清仓盈亏
(review card + detail page: totals, win rate, avg holding, counts, time
filter, summary, cumulative curve, monthly subtotals, heatmap, ranking,
per-trade list) now counts only sells whose 建清仓周期 has ended (that
round's position returned to zero, or crossed zero on a flip). Partial
sells in the currently-held round are excluded until the round closes,
then the whole round's sells count; after closing and rebuying, only
the ended round counts. Implemented as `cycleClosed` on each sell event
in `computePositions`. Per-sell 已实现盈亏 elsewhere (top summary,
trade records, symbol detail, calendar, profit details, review
rankings) is unchanged. No closed round shows 0 with
「暂无已清仓，清仓后自动计入」. No new external source.

Holdings sell entry + merged summary card (2026-12-24): each long
holding's ... menu gains 卖出 (first item) opening the trade drawer
prefilled sell side, symbol/name/market/currency, current price
(editable), today's date, empty quantity with a 全部清仓 shortcut
filling the holding quantity and validation that quantity does not
exceed the holding. The closed-P&L detail's success-rate card and
per-market metrics card merge into one summary card (成功率/清仓次数/
平均持股天数/交易股票数 once, combined; 盈亏比/利润因子/平均盈利/
平均亏损/最大单笔盈利/亏损 per currency, labeled when 全部）, with
the caliber note 仅已清仓周期计入，按清仓日期统计，移动平均成本口径.
No new external source.

Closed-P&L detail order (2026-12-24, user request): 明细列表/股票热力图/
盈亏排行榜 switch and its content moved above 累计已清仓盈亏; order is now
header → market filter → merged summary → 明细/热力图/排行榜 →
累计已清仓盈亏 → 按月小计. Content, styling, caliber unchanged.

Closed-P&L summary card trimmed (2026-12-24, user request): the per-market
A股/港股/美股 metrics sub-sections inside the merged summary card
（盈亏比/利润因子/平均盈利/平均亏损/最大单笔盈利/最大单笔亏损） are removed;
the card now shows only 成功率/清仓次数/平均持股天数/交易股票数 plus the
caliber footnote, and is correspondingly shorter. Detail/heatmap/ranking,
cumulative curve, monthly subtotals, order, and caliber unchanged.
No new source.

Closed-cycle list (2026-12-24, user screenshots): the 明细列表 view now shows
one row per closed cycle (replayed from trades; same stock closed multiple
times = multiple rows) grouped by close month with collapsible month rows and
per-currency subtotals in the 实现盈亏 column. Fixed left stock + 清仓日期
column; seven horizontally scrollable columns in three groups （实现盈亏/
盈亏比例/同期大盘 → 清仓均价/现价/清仓后距今 → 现价/清仓后距今/标签） with
sortable headers and group dots. 同期大盘 is now index change from cycle
start （建仓日） to close date. 现价 batch-fetched via existing
getCandidateQuotes (Sina/Yahoo), falling back to a <24h stored quote, else
--. 展开明细 switch expands each cycle's buy/sell detail lines. 标签 shows
the cycle tag (persisted in settings JSON `cycleTags` keyed by closing trade
id via new `setCycleTag` action; empty string = cleared) falling back to the
cycle trades' strategy field; +添加/tag opens an inline editor with strategy
suggestions. Own navy/white/grey + red-up/green-down, no red header/blue-down.
Success-rate summary card hidden when market filter is 全部， shown for a
single market with that market's four metrics. Heatmap/ranking/cumulative/
monthly modules unchanged.

Closed-cycle list narrowing + benchmark fix (2026-12-24, user screenshot):
left stock column narrowed to 96px (~1/4 phone width) with short names
（红利低波50ETF南方→红利低波，纳斯达克100指数ETF-Invesco→纳指100ETF,
标普500ETF-Vanguard→标普500ETF; generic issuer-suffix stripping, single
line truncate), first column group （实现盈亏/盈亏比例/同期大盘） fully
visible on phone, month subtotals no longer clipped under the sticky
column. 同期大盘 fake 0.00% root cause verified against live index data:
old caliber used buy-day close as base — CSI 300 2026-12-23→12-24 closes
3929.449→3929.497 (+0.001%, rounds to 0.00%) and S&P 500's 12-24 close
did not exist yet (US session not started; latest point 12-23 equalled the
base point, exactly 0). Caliber changed to previous-trading-day close
before buy date → close-date close (includes buy day): CSI 300
3956.549→3929.497 = -0.68%, S&P 500 7318.07→7378.44 = +0.83% for those
rows; unavailable still shows —, tiny true values get a third decimal.
Detail page bottom padding increased so the cumulative card clears the
shell bottom bar. No new source.

Want-to-buy list card clarity pass (2026-12-28, user-confirmed against
the grouped preview): name 16px, why/condition 13px at 1.65 line-height,
target % 16px gold, roomier row padding (18px) and group spacing, live
price demoted to small muted text at the right of the name row so the
why/condition lines get full width; card grows taller, clarity first.

Want-to-buy list (2026-12-28, user-selected grouped preview): new
`watchlist` table on the guide (home) tab below the principles card —
deep-navy card, gold target-% column, four role groups （压舱打底 /
增长引擎 / 防御弹药 / 卫星观察）, allocation band, live total.
Why-buy and buy-condition are user-authored per item, never prefilled.
Seeded once via post-submit `seedWatchlist` (only when the table is
empty, so deletions never resurrect) with the user's own list:
红利低波 515450 30%; 标普500 VOO / 纳指100 QQQM / 伯克希尔B BRK.B
10% each; 短融ETF 20% (name only, code TBD); 黄金ETF 518880 10%;
南方东西精选 5% (user's wording, code TBD); 豆粕ETF 5% (name only);
恒生科技 and 创业板基金 as observe-only (no %). Current prices for
coded items reuse the existing getCandidateQuotes (Sina/Yahoo),
polled 30s in session / 5min off-hours; unavailable prices are
omitted, never fabricated. Swipe-to-delete with undo, tap to edit,
symbol search reuses the existing local index + remote suggest.
No new external source.

Watchlist clarity + price fix (2026-12-28, user screenshot): card
compacted back to the grouped preview proportions (name/pct 15px,
why/condition 12px/1.55, row padding 10px, group title margin 14px)
so 7-8 rows show per screen; allocation band colors now gold/blue-grey
only (#c9a86a/#6f96c4/#a8bdd6/#546f95). Missing prices root cause:
`enrichCandidateQuotes` capped the Sina batch at 1.5s while the request
itself measures ~1.2s, so the whole batch timed out and only Yahoo
fallback survivors (VOO) showed; cap raised to 4s, Yahoo fallback
2.5s with no 6-item slice. Sina has no BRK.B (gb_brkb price恒0,
gb_brk_b empty; Tencent qt.gtimg.cn unreachable, Yahoo 429, Stooq
bot-blocked — all tested 2026-12-28), so US gaps now fall back to
CNBC batch quotes
`https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=BRK.B|VOO|QQQM&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json`
(free, no key; values matched Sina for VOO/QQQM, BRK.B 587.84).
Client also re-polls every 20s while any coded watchlist price is
still missing.

Watchlist price removed + card coordination (2026-12-28, user request):
想买清单 rows no longer show current price/change and the card no longer
polls quotes (getCandidateQuotes itself stays for search candidates and
closed-cycle 现价）. 股票准则 white card and 想买清单 navy card unified:
both rounded-[20px], px-5 padding, 12px gap between them; principles
type/rows tightened (title 19px, rows py-2, quote 12.5px/1.6), watchlist
header/band spacing tightened (title 19px, band mt-3). Content and
colors unchanged.

Watchlist white-card unification (2026-12-28, user chose option A):
想买清单 changed from deep-navy + champagne-gold to a white card unified
with the 股票准则 card — white surface, light blue-grey hairline border,
rounded-[20px], px-5 padding, same soft shadow (dark mode follows the
principles card's navy gradient). All gold removed: TARGET ALLOCATION
grey-blue eyebrow, serif navy title, navy bold target-% column, navy
group titles with blue-grey hairlines and grey group subtotals, dark
names / grey codes, grey-blue 为什么买， navy 什么条件买， allocation
band in deep-navy→blue-grey gradient (#173763/#4a6fa0/#8fa9c9/#c3d2e6),
add button light-grey circle with navy plus. Groups, content, and
add/edit/swipe-delete unchanged; no other page touched. No new source.

Trade drawer fixed size (2026-12-29, user screenshots): the 记一笔 drawer
is now fixed at 92dvh tall in both AI and manual modes (same width/height,
no jump when switching the segmented toggle); title + toggle stay pinned,
the mode content scrolls inside the drawer (AI panel at top with blank
space below), and the manual submit button is pinned to the drawer bottom.
No new source.
Quick-entry preview gating (2026-12-29, user screenshot): typing only
「买入」no longer pops the 标的待确认 card; the preview/confirm card and
save button appear only once a symbol is recognized (candidate or pickable
alternatives). Direction-only / incomplete input shows just the input and
examples; recognized symbol with missing price/quantity still allows
in-card fill-in. No new source.
No-feel refresh (2026-12-29, user: 页面总是刷新): client quote polling
removed — the 30s in-session / 5min off-hours interval spun the refresh
icon, ticked the updated-at clock, and re-rendered on every price change.
Now quotes fetch once on page open and once on return to foreground
(skipped while a drawer is open or an input is focused), plus the manual
refresh button (only manual refresh spins the icon). Unchanged prices
still merge without re-render; changed prices update numbers only.
Server-side scheduled refresh/alerts unchanged. No new source.
Drawer keyboard stability + silent incremental quotes (2026-12-29, user
screenshots: drawer sank exposing the A-share card, then filled the screen,
when the keyboard opened; user asked for 同花顺-style refresh): the trade
drawer no longer sizes with dvh — on open it locks pixel height (92% of the
then viewport) and top-anchors with an 8% top margin, so keyboard
open/close never moves or resizes the sheet (only width change/rotation
relocks; AI/manual equal size kept). Focusing an input scrolls only the
drawer's inner content (extra bottom scroll room) to bring the field above
the keyboard. Quote refresh is silent incremental again: every 20s during
market hours (client session windows mirror the server's; background stops,
returning to foreground fetches once, drawer open / input focused skips),
merging only quote rows whose price/changePct/prevClose actually changed —
unchanged rows keep their object and updated-at text, all-unchanged means
zero re-render, no spinner except manual refresh. No new source.
Drawer height per user screenshot (2026-12-29, "高度不是应该这样吗"): the
记一笔 drawer is ~44% of viewport height (locked px at open, min 340px),
bottom-anchored — not 92svh top-full. With the keyboard open it slides up
(visualViewport inset, 300ms transition) so its bottom sits right above the
keyboard and its top lands ~18% down the screen, content filling the box
(AI textarea stretches to fill, no large blank area); keyboard closed it
rests at the screen bottom. AI/manual share the same height, manual form
scrolls inside with the submit button pinned at the drawer bottom.
Desktop keeps the centered 92svh sheet. No new source.
Drawer height correction + image recognition (2026-12-29, user screenshots):
manual drawer height unchanged (~44svh locked px, bottom-anchored,
keyboard lifts whole sheet). AI mode same height; its content compacted
to fit without clipping — single-line 48px input auto-growing to max
3 lines, one-row horizontally scrollable example chips, image button
beside the input. Confirm card appearance grows the drawer smoothly
by measured content height up to 72svh (inner scroll beyond), shrinking
back when the card clears; keyboard-open height capped to the visible
area above the keyboard. New `recognizeTradeImage` action: user picks/
shoots a trade-confirmation screenshot (同花顺/富途 etc.), client
compresses to JPEG (long edge 1800px), server vision inference
(`ctx.inference.complete` with image) extracts per-trade side/market/
symbol/name/price/quantity-or-lots/fee/date; unclear fields return
null and surface as 待确认 in the existing preview cards (editable,
removable, 转手动， confirm-to-save with undo). Nothing is saved by
recognition itself; failure shows an honest message suggesting manual
entry. No image bytes are persisted.
No page-side polling (2026-12-29, user final): all client timers for
quotes removed (incl. the 20s silent incremental poll). Prices fetch
once on page open, once on return to foreground, and on manual refresh
only; staying on the page, numbers never change on their own. Server
scheduled refresh and price alerts unchanged.
Zero auto-refresh, final (2026-12-29, user complaint): removed the
20s quote interval, the on-open quote fetch (600ms timer), and the
visibilitychange foreground fetch. State query is staleTime Infinity
with refetchOnMount/Focus/Reconnect all false; search/benchmark/cycle
queries also never refetch on focus/reconnect. After opening, the page
does no timed fetch, re-pull, or re-render — only the manual refresh
button (and the user's own saves) update data. Remaining setTimeouts
are interaction-only (notice auto-dismiss, search debounce, focus
reveal, cache write). AI drawer now shrinks to measured content height
(no blank area under the card; examples wrap fully), confirm card
expands it up to 78svh; manual drawer height unchanged.
Manual drawer unfolded (2026-12-29, user screenshot "这个怎么还是折叠了"):
manual/editing drawer expands to ~85svh (locked px at open, keyboard
lifts whole sheet and caps height to visible area above keyboard) so
symbol/price/quantity/date/fee fields are visible on open; submit stays
pinned below the scroll area and never covers fields (scroll bottom
padding reduced to pb-4). AI mode keeps content-fit height, confirm
card up to 78svh. No new source.
Quote freeze + A500 recognition (2026-12-29, user complaints):
refresh source hunt — client has no setInterval/refetchInterval/
visibilitychange refetch, state query staleTime Infinity with focus/
reconnect/mount refetch off; the remaining mover is the server-side
5-minute scheduled refreshQuotes writing the quotes table, whose
changes reach the open page and jump numbers/updated-at text.
Displayed quotes are now frozen at page open (new symbols merge in,
manual-price toggles apply immediately); only the manual refresh
button (and user-initiated alert check) updates the frozen values.
Image recognition: name containing A500 with no code puts
563360 A500ETF华泰柏瑞 first in candidates (local-first merge over
remote results), candidate chips show Chinese short names instead of
English full names (A500 English names -> 中证A500ETF), and a code
visible in the image locks that symbol with no candidate chips.
No new source.
Tonghuashun-style silent refresh (2026-12-29, user: 页面永不刷新、价格静默
更新到当前分钟；supersedes the quote-freeze entries above): during trading
hours the client polls `refreshQuotes` with `poll=true` about every 3s
(after the previous fetch completes); server fetches only markets in
session, writes the DB only when price/change/prevClose actually changed
(no platform push / whole-page re-render when flat), returns fetch-time
`updatedAt` so the displayed 更新时间 follows the current minute, skips
the plan-alert check when nothing changed, and throttles the Yahoo
fallback for Sina-missing symbols (e.g. BRK.B) to ~1/min. Client merges
incrementally (`mergeQuotes`): only changed quote entries are replaced,
unchanged keeps object identity, all-unchanged returns the same Map —
zero re-render, layout/scroll/drawer/input/selection untouched; the
updated-at text advances at most once per minute when price is flat.
Background tab stops polling, foreground return fetches once; closed
markets are not fetched and are labeled 休市 (summary chip + holdings row
+ detail header); bottom-sheet drawers or focused inputs pause updates
(fullscreen symbol detail does not), closing/blurring syncs and refetches
immediately; manual refresh button and pull-to-refresh retained. Verified
in probe 2026-12-29 11:20–11:21 CST: 159915 detail price ticked
2.238→2.236, 更新时间 11:20→11:21 (current minute), 65s idle pixel diff
0.604% confined to number glyphs, layout identical. No new source.
Trade drawer motion (2026-12-29, user reference 咔皮记账 recording):
记一笔 sheet expands smoothly from the bottom into a rounded card
(420ms iOS-spring transform, backdrop fade), closes by sliding down
(300ms, resets deferred until unmount, keyboard dismissed in sync);
keyboard movement is tracked per-frame via visualViewport + rAF and the
card transform follows 1:1 with transitions disabled while the keyboard
moves (no lag/jump), height transitions (380ms spring) only for
AI/manual mode and confirm-card growth; segmented AI/手动 has a sliding
indicator and content crossfades. Function unchanged; silent-refresh
standard kept (drawer open still pauses quote updates). No new source.
Bottom input bar (2026-12-29, user: 页面也优化下，参考我发的，输入这块；
咔皮记账 recording): trades tab top AI记一笔/记一笔 buttons replaced by a
resident bottom rounded input bar (「说一句记交易…」+ image-recognition
icon + 手动 entry, safe-area offset, list bottom padding so rows scroll
clear). Tapping the bar expands the existing sheet smoothly and
auto-focuses the one-sentence input (keyboard tracked 1:1 as before);
the image icon picks screenshots directly from the bar (keeps the user
gesture) and hands the files to QuickTradePanel, which recognizes them
once on open without raising the keyboard; 手动 opens the manual form
fully expanded. Sheet gains a grab handle and larger top radius; while
the sheet is open the bar slides down/fades out, and on close it slides
back in sync with the sheet retracting. AI/手动 sliding indicator and
silent quote refresh unchanged; no other page touched. No new source.
