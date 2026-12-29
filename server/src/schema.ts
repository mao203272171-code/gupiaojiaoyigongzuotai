import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const trades = sqliteTable("trades", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  market: text("market", { enum: ["A", "HK", "US"] }).notNull(),
  side: text("side", { enum: ["buy", "sell"] }).notNull(),
  symbol: text("symbol").notNull(),
  name: text("name").notNull().default(""),
  price: real("price").notNull(),
  quantity: real("quantity").notNull(),
  fee: real("fee").notNull().default(0),
  tradeDate: text("trade_date").notNull(),
  reason: text("reason").notNull().default(""),
  strategy: text("strategy").notNull().default(""),
  emotion: text("emotion").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const reviews = sqliteTable("reviews", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  reviewDate: text("review_date").notNull(),
  market: text("market").notNull().default(""),
  title: text("title").notNull().default(""),
  content: text("content").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const quotes = sqliteTable("quotes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  market: text("market", { enum: ["A", "HK", "US"] }).notNull(),
  symbol: text("symbol").notNull(),
  currentPrice: real("current_price").notNull(),
  changePct: real("change_pct"),
  /** 昨收价：详情页「当日盈亏参考」= 持仓股数 ×（现价 − 昨收）。 */
  prevClose: real("prev_close"),
  source: text("source").notNull().default(""),
  isManual: integer("is_manual", { mode: "boolean" }).notNull().default(false),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** 每只标的（市场+代码）一份用户自设的交易计划，清仓后保留。 */
export const plans = sqliteTable("plans", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  market: text("market", { enum: ["A", "HK", "US"] }).notNull(),
  symbol: text("symbol").notNull(),
  name: text("name").notNull().default(""),
  maxAmount: real("max_amount"),
  maxShares: real("max_shares"),
  maxPct: real("max_pct"),
  totalCapital: real("total_capital"),
  stopPrice: real("stop_price"),
  maxLossAmount: real("max_loss_amount"),
  maxLossPct: real("max_loss_pct"),
  stopNote: text("stop_note").notNull().default(""),
  logic: text("logic").notNull().default(""),
  status: text("status", { enum: ["active", "done", "abandoned"] }).notNull().default("active"),
  /** JSON：[{id,price,reducePct,reduceShares,executed,executedDate}] */
  takeProfits: text("take_profits").notNull().default("[]"),
  /** JSON：[{id,triggerPrice,shares,amount,executed,executedDate}] */
  addSteps: text("add_steps").notNull().default("[]"),
  /** 邮件提醒：计划级开关（默认开）；止损线提醒状态（档位状态在 JSON 里）。 */
  alertEnabled: integer("alert_enabled", { mode: "boolean" }).notNull().default(true),
  stopAlertedAt: text("stop_alerted_at"),
  stopAlertFailCount: integer("stop_alert_fail_count").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * 每只标的（市场+代码）一份用户自填的投资画像：六分类 + 五问
 * （买的是什么 / 为什么买 / 靠什么赚钱 / 增长快不快 / 懂不懂这个生意）。
 * 与交易计划相互独立，清仓后保留、重买自动关联；不预填、不自动定类。
 */
export const symbolProfiles = sqliteTable("symbol_profiles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  market: text("market", { enum: ["A", "HK", "US"] }).notNull(),
  symbol: text("symbol").notNull(),
  name: text("name").notNull().default(""),
  category: text("category", {
    enum: ["slow_growth", "stable_growth", "fast_growth", "cyclical", "turnaround", "asset_rich"],
  }),
  whatBuy: text("what_buy").notNull().default(""),
  whyBuy: text("why_buy").notNull().default(""),
  howEarn: text("how_earn").notNull().default(""),
  growthSpeed: text("growth_speed", { enum: ["fast", "steady", "slow", "cyclical"] }),
  growthNote: text("growth_note").notNull().default(""),
  understandLevel: text("understand_level", { enum: ["know", "partial", "dont_know"] }),
  /** 个股笔记一句话（如「每跌10块加仓1手」），与计划持有逻辑相互独立。 */
  note: text("note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** 手动记录的分红（日期+金额），计入个股总收益展示。 */
export const dividends = sqliteTable("dividends", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  market: text("market", { enum: ["A", "HK", "US"] }).notNull(),
  symbol: text("symbol").notNull(),
  name: text("name").notNull().default(""),
  amount: real("amount").notNull(),
  dividendDate: text("dividend_date").notNull(),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * 想买清单：用户想买的标的 + 目标仓位，按角色分组
 * （压舱打底 / 增长引擎 / 防御弹药 / 卫星观察）。
 * 为什么买、什么条件买由用户自己填，服务端不预填文案；
 * 代码未定的标的 market 为 null、symbol 为空，只存名称；
 * 观察中的标的 targetPct 为 null（不计入目标仓位合计）。
 */
export const watchlist = sqliteTable("watchlist", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  market: text("market", { enum: ["A", "HK", "US"] }),
  symbol: text("symbol").notNull().default(""),
  name: text("name").notNull().default(""),
  groupKey: text("group_key", {
    enum: ["ballast", "growth", "defense", "satellite"],
  })
    .notNull()
    .default("satellite"),
  targetPct: real("target_pct"),
  amount: real("amount"),
  whyBuy: text("why_buy").notNull().default(""),
  buyCondition: text("buy_condition").notNull().default(""),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
