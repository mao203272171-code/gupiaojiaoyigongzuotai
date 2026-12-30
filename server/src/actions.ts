import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq, and } from "drizzle-orm";
import { privileged } from "@space/privileged";
import * as schema from "./schema";

const marketSchema = z.enum(["A", "HK", "US"]);
const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为年-月-日")
  .refine((v) => {
    const [y = 0, m = 0, d = 0] = v.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }, "日期不存在，请核对");
// 交易日期不能是未来（容忍时区差一天：用户本地今天可能比 UTC 快一天）
const tradeDateSchema = dateSchema.refine((v) => {
  const limit = new Date(Date.now() + 36 * 3600_000).toISOString().slice(0, 10);
  return v <= limit;
}, "交易日期不能是未来，请核对");

const tradeFields = {
  market: marketSchema,
  side: z.enum(["buy", "sell"]),
  symbol: z.string().trim().min(1, "请填写股票代码").max(20, "代码太长了"),
  name: z.string().trim().max(40, "名称太长了").default(""),
  price: z.number().positive("价格必须大于 0").max(1e9),
  quantity: z.number().positive("数量必须大于 0").max(1e12),
  fee: z.number().min(0, "费用不能为负").max(1e9).default(0),
  tradeDate: tradeDateSchema,
  reason: z.string().trim().max(2000).default(""),
  strategy: z.string().trim().max(40).default(""),
  emotion: z.string().trim().max(20).default(""),
};

const tradeOut = z.object({
  id: z.number(),
  market: marketSchema,
  side: z.enum(["buy", "sell"]),
  symbol: z.string(),
  name: z.string(),
  price: z.number(),
  quantity: z.number(),
  fee: z.number(),
  tradeDate: z.string(),
  reason: z.string(),
  strategy: z.string(),
  emotion: z.string(),
});

const reviewOut = z.object({
  id: z.number(),
  reviewDate: z.string(),
  market: z.string(),
  title: z.string(),
  content: z.string(),
});

const quoteOut = z.object({
  market: marketSchema,
  symbol: z.string(),
  currentPrice: z.number(),
  changePct: z.number().nullable(),
  prevClose: z.number().nullable(),
  source: z.string(),
  isManual: z.boolean(),
  updatedAt: z.string(),
});

const planStatusSchema = z.enum(["active", "done", "abandoned"]);
const nullablePositive = z.number().positive().max(1e12).nullable();
/* 档位执行关联：executePlanStep 记交易时写入关联交易 id 与实际成交
   快照（价格/股数），详情显示实际执行情况；旧计划 JSON 没有这些字段，
   用 default(null) 兼容解析，用户已建计划完整保留。 */
const executedLinkFields = {
  executed: z.boolean(),
  executedDate: dateSchema.nullable(),
  executedTradeId: z.number().int().positive().nullable().default(null),
  executedPrice: z.number().positive().max(1e9).nullable().default(null),
  executedShares: z.number().positive().max(1e12).nullable().default(null),
  /* 邮件提醒状态：已提醒时间（去重）、连续失败次数（限重试）；
     价格回到触发价另一侧 0.5% 以外自动重新武装（清空两者）。 */
  alertedAt: z.string().max(40).nullable().default(null),
  alertFailCount: z.number().int().min(0).max(99).default(0),
};
const takeProfitSchema = z.object({
  id: z.string().min(1).max(40),
  price: z.number().positive().max(1e9),
  reducePct: z.number().positive().max(100).nullable(),
  reduceShares: z.number().positive().max(1e12).nullable(),
  ...executedLinkFields,
});
const addStepSchema = z.object({
  id: z.string().min(1).max(40),
  triggerPrice: z.number().positive().max(1e9),
  shares: z.number().positive().max(1e12).nullable(),
  amount: z.number().positive().max(1e12).nullable(),
  ...executedLinkFields,
});
const planFields = {
  market: marketSchema,
  symbol: z.string().trim().min(1).max(20),
  name: z.string().trim().max(40).default(""),
  maxAmount: nullablePositive,
  maxShares: nullablePositive,
  maxPct: z.number().positive().max(100).nullable(),
  totalCapital: nullablePositive,
  stopPrice: z.number().positive().max(1e9).nullable(),
  maxLossAmount: nullablePositive,
  maxLossPct: z.number().positive().max(100).nullable(),
  stopNote: z.string().trim().max(500).default(""),
  logic: z.string().trim().max(5000).default(""),
  status: planStatusSchema,
  takeProfits: z.array(takeProfitSchema).max(20),
  addSteps: z.array(addStepSchema).max(30),
  alertEnabled: z.boolean().default(true),
  stopAlertedAt: z.string().max(40).nullable().default(null),
  stopAlertFailCount: z.number().int().min(0).max(99).default(0),
};
const planOut = z.object({
  id: z.number(),
  ...planFields,
  createdAt: z.string(),
  updatedAt: z.string(),
});

/* 投资画像：六分类 + 五问，用户自填；category/growthSpeed/understandLevel
   为 null 表示还没选，服务端不替用户定类。 */
const profileFields = {
  market: marketSchema,
  symbol: z.string().trim().min(1).max(20),
  name: z.string().trim().max(40).default(""),
  category: z
    .enum(["slow_growth", "stable_growth", "fast_growth", "cyclical", "turnaround", "asset_rich"])
    .nullable(),
  whatBuy: z.string().trim().max(1000).default(""),
  whyBuy: z.string().trim().max(1000).default(""),
  howEarn: z.string().trim().max(1000).default(""),
  growthSpeed: z.enum(["fast", "steady", "slow", "cyclical"]).nullable(),
  growthNote: z.string().trim().max(300).default(""),
  understandLevel: z.enum(["know", "partial", "dont_know"]).nullable(),
  note: z.string().trim().max(1000).default(""),
};
const profileOut = z.object({
  id: z.number(),
  ...profileFields,
  createdAt: z.string(),
  updatedAt: z.string(),
});

const dividendFields = {
  market: marketSchema,
  symbol: z.string().trim().min(1).max(20),
  name: z.string().trim().max(40).default(""),
  amount: z.number().positive("分红金额必须大于 0").max(1e12),
  dividendDate: dateSchema,
  note: z.string().trim().max(200).default(""),
};
const dividendOut = z.object({
  id: z.number(),
  ...dividendFields,
});

/* 想买清单：目标仓位按角色分组；为什么买 / 什么条件买用户自填，
   不预填文案。代码未定的标的 market=null、symbol=""，只存名称；
   观察中的标的 targetPct=null，不计入目标仓位合计。 */
const watchlistGroupSchema = z.enum(["ballast", "growth", "defense", "satellite"]);
const watchlistFields = {
  market: marketSchema.nullable(),
  symbol: z.string().trim().max(20, "代码太长了").default(""),
  name: z.string().trim().min(1, "请填写标的名称").max(40, "名称太长了"),
  groupKey: watchlistGroupSchema,
  targetPct: z.number().positive("目标仓位要大于 0").max(100, "目标仓位不能超过 100%").nullable(),
  amount: z.number().positive("打算买金额要大于 0").max(1e12).nullable(),
  whyBuy: z.string().trim().max(1000).default(""),
  buyCondition: z.string().trim().max(1000).default(""),
};
const watchlistOut = z.object({
  id: z.number(),
  ...watchlistFields,
  sortOrder: z.number(),
});

/* 邮件提醒配置：非密钥部分存 settings.emailAlertConfig，授权码单独存
   settings.emailAlertSecret，只在服务端读取、永不回显给客户端。 */
const emailConfigSchema = z.object({
  enabled: z.boolean(),
  to: z.string().max(255),
  host: z.string().max(255),
  port: z.number().int().min(1).max(65535),
  secure: z.boolean(),
  user: z.string().max(255),
  from: z.string().max(255),
});
type EmailConfig = z.infer<typeof emailConfigSchema>;
const DEFAULT_EMAIL_CONFIG: EmailConfig = {
  enabled: true,
  to: "",
  host: "",
  port: 465,
  secure: true,
  user: "",
  from: "",
};
const emailLogSchema = z.array(
  z.object({
    at: z.string(),
    market: z.string(),
    symbol: z.string(),
    name: z.string(),
    stepLabel: z.string(),
    ok: z.boolean(),
    detail: z.string(),
  }),
);
type EmailLogEntry = z.infer<typeof emailLogSchema>[number];

const checklistSchema = z.object({
  checked: z.array(z.string().max(80)).max(200),
  custom: z
    .array(z.object({ id: z.string().max(80), label: z.string().trim().min(1).max(120) }))
    .max(100),
});

const calcDefaultsSchema = z.record(
  z.string(),
  z.object({
    capital: z.number().min(0).max(1e12),
    riskPct: z.number().min(0).max(100),
    lotSize: z.number().int().positive().max(100000),
    maxPosPct: z.number().min(0).max(100),
  }),
);

function requireOwner(ctx: Ctx) {
  // Block every identified non-owner (peer collaborators, share-link
  // guests, connections the owner's Muse acts for). Calls with no
  // viewer are platform-internal (owner's agent, scheduled refresh,
  // audit harness): retested 2026-12-29 — requiring viewer.isOwner
  // makes getState fail and the page cannot load its data, so
  // no-viewer calls pass. This space holds private trading records
  // and must not be shared publicly.
  if (ctx.viewer && !ctx.viewer.isOwner) {
    throw new Error("交易记录仅所有者本人可查看和修改");
  }
}

async function readSetting<T>(ctx: Ctx, key: string, fallback: T, parse: (v: unknown) => T): Promise<T> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.settings).where(eq(schema.settings.key, key));
  const row = rows[0];
  if (!row) return fallback;
  try {
    return parse(JSON.parse(row.value));
  } catch {
    return fallback;
  }
}

async function writeSetting(ctx: Ctx, key: string, value: unknown) {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.settings)
    .values({ key, value: JSON.stringify(value) })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value: JSON.stringify(value) } });
}

function parsePlanSteps<T>(raw: string, schema: z.ZodType<T>): T[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: T[] = [];
    for (const item of parsed) {
      const r = schema.safeParse(item);
      if (r.success) out.push(r.data);
    }
    return out;
  } catch {
    return [];
  }
}


/* ---------- 交易计划邮件提醒 ----------
   检查时机：refreshQuotes 每次刷新后（页面轮询 + 每 5 分钟定时任务，
   页面不开也查）。加仓档现价≤触发价、减仓档现价≥目标价、止损线
   现价≤止损价时发邮件；只提醒未执行档，同一档只发一次，价格回到
   触发价另一侧 0.5% 以外自动重新武装。同一标的多档同时触发合并
   一封；发送失败记日志并在下次检查重试（最多 3 次）。全局与计划级
   开关默认开；邮箱未配置完整时不发送也不标记，配好后仍到位会补发。 */

const ALERT_REARM_BUFFER = 0.005;
const ALERT_MAX_FAILS = 3;

function emailConfigReady(c: EmailConfig, secret: string): boolean {
  return Boolean(c.enabled && c.to && c.host && c.user && secret);
}

async function appendEmailLogs(ctx: Ctx, entries: EmailLogEntry[]) {
  if (entries.length === 0) return;
  const prev = await readSetting(ctx, "emailAlertLogs", [] as EmailLogEntry[], (v) =>
    emailLogSchema.parse(v),
  );
  await writeSetting(ctx, "emailAlertLogs", [...entries, ...prev].slice(0, 50));
}

interface AlertCandidate {
  kind: "tp" | "add" | "stop";
  stepId: string | null;
  label: string;
  planPrice: number;
  shares: number | null;
  amount: number | null;
}

function fmtAlertPrice(v: number): string {
  return v.toLocaleString("zh-CN", { minimumFractionDigits: 0, maximumFractionDigits: v < 10 ? 3 : 2 });
}

async function runPlanAlertCheck(ctx: Ctx): Promise<{ sent: number; failed: number }> {
  const db = ctx.db<typeof schema>();
  const config = await readSetting(ctx, "emailAlertConfig", DEFAULT_EMAIL_CONFIG, (v) =>
    emailConfigSchema.parse(v),
  );
  const secret = await readSetting(ctx, "emailAlertSecret", "", (v) => (typeof v === "string" ? v : ""));
  const ready = emailConfigReady(config, secret);
  const planRows = (await db.select().from(schema.plans)).filter((r) => r.status === "active");
  if (planRows.length === 0) return { sent: 0, failed: 0 };
  const quoteRows = await db.select().from(schema.quotes);
  const quoteMap = new Map(quoteRows.map((q) => [`${q.market}|${q.symbol}`, q]));
  const tradeRows = await db
    .select()
    .from(schema.trades)
    .orderBy(asc(schema.trades.tradeDate), asc(schema.trades.id));
  // 移动平均成本持仓（与客户端口径一致），邮件里报当前持仓与成本
  const positions = new Map<string, { qty: number; avgCost: number }>();
  for (const t of tradeRows) {
    const key = `${t.market}|${t.symbol}`;
    const pos = positions.get(key) ?? { qty: 0, avgCost: 0 };
    if (t.side === "buy") {
      if (pos.qty >= 0) {
        pos.avgCost = (pos.qty * pos.avgCost + t.quantity * t.price + t.fee) / (pos.qty + t.quantity);
        pos.qty += t.quantity;
      } else {
        pos.qty += t.quantity;
        if (pos.qty <= 0) pos.avgCost = pos.qty === 0 ? 0 : pos.avgCost;
      }
    } else {
      pos.qty -= t.quantity;
      if (pos.qty === 0) pos.avgCost = 0;
      else if (pos.qty < 0 && pos.avgCost === 0) pos.avgCost = t.price;
    }
    positions.set(key, pos);
  }

  let sent = 0;
  let failed = 0;
  const logs: EmailLogEntry[] = [];
  const nowIso = new Date().toISOString();
  const nowText = new Date().toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  for (const plan of planRows) {
    const quote = quoteMap.get(`${plan.market}|${plan.symbol}`);
    if (!quote) continue;
    const price = quote.currentPrice;
    const pos = positions.get(`${plan.market}|${plan.symbol}`) ?? { qty: 0, avgCost: 0 };
    let takeProfits = parsePlanSteps(plan.takeProfits, takeProfitSchema);
    let addSteps = parsePlanSteps(plan.addSteps, addStepSchema);
    let stopAlertedAt = plan.stopAlertedAt;
    let stopAlertFailCount = plan.stopAlertFailCount;
    let dirty = false;
    const candidates: AlertCandidate[] = [];

    takeProfits = takeProfits.map((step, i) => {
      if (price < step.price * (1 - ALERT_REARM_BUFFER) && (step.alertedAt || step.alertFailCount > 0)) {
        dirty = true;
        return { ...step, alertedAt: null, alertFailCount: 0 };
      }
      if (
        ready &&
        plan.alertEnabled &&
        !step.executed &&
        price >= step.price &&
        !step.alertedAt &&
        step.alertFailCount < ALERT_MAX_FAILS
      ) {
        const shares =
          step.reduceShares ??
          (step.reducePct !== null && pos.qty > 0 ? Math.round((pos.qty * step.reducePct) / 100) : null);
        candidates.push({
          kind: "tp",
          stepId: step.id,
          label: `减仓 ${i + 1} 档`,
          planPrice: step.price,
          shares,
          amount: shares !== null ? shares * step.price : null,
        });
      }
      return step;
    });
    addSteps = addSteps.map((step, i) => {
      if (price > step.triggerPrice * (1 + ALERT_REARM_BUFFER) && (step.alertedAt || step.alertFailCount > 0)) {
        dirty = true;
        return { ...step, alertedAt: null, alertFailCount: 0 };
      }
      if (
        ready &&
        plan.alertEnabled &&
        !step.executed &&
        price <= step.triggerPrice &&
        !step.alertedAt &&
        step.alertFailCount < ALERT_MAX_FAILS
      ) {
        const shares =
          step.shares ??
          (step.amount !== null && step.triggerPrice > 0
            ? Math.floor(step.amount / step.triggerPrice)
            : null);
        candidates.push({
          kind: "add",
          stepId: step.id,
          label: `加仓 ${i + 1} 档`,
          planPrice: step.triggerPrice,
          shares,
          amount: step.amount ?? (shares !== null ? shares * step.triggerPrice : null),
        });
      }
      return step;
    });
    if (plan.stopPrice !== null) {
      if (price > plan.stopPrice * (1 + ALERT_REARM_BUFFER) && (stopAlertedAt || stopAlertFailCount > 0)) {
        stopAlertedAt = null;
        stopAlertFailCount = 0;
        dirty = true;
      } else if (
        ready &&
        plan.alertEnabled &&
        price <= plan.stopPrice &&
        !stopAlertedAt &&
        stopAlertFailCount < ALERT_MAX_FAILS
      ) {
        candidates.push({
          kind: "stop",
          stepId: null,
          label: "止损线",
          planPrice: plan.stopPrice,
          shares: pos.qty > 0 ? pos.qty : null,
          amount: pos.qty > 0 ? pos.qty * price : null,
        });
      }
    }

    if (candidates.length > 0) {
      const name = plan.name || plan.symbol;
      const currency = CURRENCY[plan.market];
      const single = candidates.length === 1 ? candidates[0] : undefined;
      const subject = single
        ? `【${single.kind === "add" ? "加仓" : single.kind === "tp" ? "减仓" : "止损"}提醒】${name}(${plan.symbol}) 已到 ${fmtAlertPrice(single.planPrice)} 档位`
        : `【计划提醒】${name}(${plan.symbol}) ${candidates.length} 档到位（${candidates.map((c) => c.label).join("、")}）`;
      const lines = [
        `${name}（${plan.symbol} · ${plan.market === "A" ? "A股" : plan.market === "HK" ? "港股" : "美股"} ${currency}）交易计划价格到位：`,
        "",
        ...candidates.map((c) => {
          const action =
            c.kind === "add" ? "计划加仓" : c.kind === "tp" ? "计划减仓" : "止损线触发";
          const size =
            c.shares !== null
              ? `，${action}约 ${c.shares.toLocaleString("zh-CN")} 股${c.amount !== null ? `（约 ${currency} ${Math.round(c.amount).toLocaleString("zh-CN")}）` : ""}`
              : "";
          return `· ${c.label}：${c.kind === "tp" ? "目标价" : c.kind === "add" ? "触发价" : "止损价"} ${fmtAlertPrice(c.planPrice)}${size}`;
        }),
        "",
        `当前价 ${fmtAlertPrice(price)}${quote.changePct !== null ? `（当日 ${quote.changePct > 0 ? "+" : ""}${quote.changePct.toFixed(2)}%）` : ""}，触发时间 ${nowText}`,
        pos.qty !== 0
          ? `当前持仓 ${pos.qty.toLocaleString("zh-CN")} 股，平均成本 ${fmtAlertPrice(pos.avgCost)}`
          : "当前未持有该标的",
        "",
        "打开股票交易工作台的持仓页，点这只标的即可按计划执行对应档位。",
      ];
      let ok = false;
      let detail = "";
      try {
        const result = await ctx.executePrivileged(privileged.sendSmtpEmail, {
          host: config.host,
          port: config.port,
          secure: config.secure,
          user: config.user,
          password: secret,
          from: config.from || config.user,
          to: config.to,
          subject,
          text: lines.join("\n"),
        });
        ok = result.ok;
        detail = result.detail;
      } catch (e) {
        detail = e instanceof Error ? e.message : String(e);
      }
      dirty = true;
      const markCandidate = <T extends { id: string; alertedAt: string | null; alertFailCount: number }>(
        rows: T[],
        id: string | null,
      ) =>
        rows.map((r) =>
          r.id === id
            ? ok
              ? { ...r, alertedAt: nowIso, alertFailCount: 0 }
              : { ...r, alertFailCount: r.alertFailCount + 1 }
            : r,
        );
      for (const c of candidates) {
        if (c.kind === "tp") takeProfits = markCandidate(takeProfits, c.stepId);
        else if (c.kind === "add") addSteps = markCandidate(addSteps, c.stepId);
        else if (ok) {
          stopAlertedAt = nowIso;
          stopAlertFailCount = 0;
        } else {
          stopAlertFailCount += 1;
        }
        logs.push({
          at: nowIso,
          market: plan.market,
          symbol: plan.symbol,
          name,
          stepLabel: c.label,
          ok,
          detail: ok ? `已发送到 ${config.to}` : detail.slice(0, 300),
        });
        if (ok) sent += 1;
        else failed += 1;
      }
    }

    if (dirty) {
      await db
        .update(schema.plans)
        .set({
          takeProfits: JSON.stringify(takeProfits),
          addSteps: JSON.stringify(addSteps),
          stopAlertedAt,
          stopAlertFailCount,
          updatedAt: new Date(),
        })
        .where(eq(schema.plans.id, plan.id));
    }
  }
  await appendEmailLogs(ctx, logs);
  return { sent, failed };
}

export const Actions = {
  getState: defineAction({
    description: "读取全部交易记录、复盘笔记、手工现价与工作台设置（检查清单和仓位计算默认值）。",
    request: z.object({}),
    response: z.object({
      trades: z.array(tradeOut),
      reviews: z.array(reviewOut),
      quotes: z.array(quoteOut),
      plans: z.array(planOut),
      profiles: z.array(profileOut),
      dividends: z.array(dividendOut),
      watchlist: z.array(watchlistOut),
      /* 清仓周期标签：键为该周期清仓那笔交易 id，值为标签（空串表示已清除，
         不再回落显示交易策略字段）。 */
      cycleTags: z.record(z.string(), z.string()),
      emailAlerts: z.object({
        config: emailConfigSchema.extend({ hasPassword: z.boolean() }),
        logs: emailLogSchema,
      }),
      checklist: checklistSchema,
      calcDefaults: calcDefaultsSchema,
    }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const tradeRows = await db
        .select()
        .from(schema.trades)
        .orderBy(asc(schema.trades.tradeDate), asc(schema.trades.id));
      const reviewRows = await db
        .select()
        .from(schema.reviews)
        .orderBy(desc(schema.reviews.reviewDate), desc(schema.reviews.id));
      const quoteRows = await db.select().from(schema.quotes);
      const planRows = await db.select().from(schema.plans).orderBy(asc(schema.plans.id));
      const profileRows = await db
        .select()
        .from(schema.symbolProfiles)
        .orderBy(asc(schema.symbolProfiles.id));
      const dividendRows = await db
        .select()
        .from(schema.dividends)
        .orderBy(desc(schema.dividends.dividendDate), desc(schema.dividends.id));
      const watchlistRows = await db
        .select()
        .from(schema.watchlist)
        .orderBy(asc(schema.watchlist.sortOrder), asc(schema.watchlist.id));
      const checklist = await readSetting(ctx, "checklist", { checked: [], custom: [] }, (v) =>
        checklistSchema.parse(v),
      );
      const calcDefaults = await readSetting(ctx, "calcDefaults", {}, (v) =>
        calcDefaultsSchema.parse(v),
      );
      const emailConfig = await readSetting(ctx, "emailAlertConfig", DEFAULT_EMAIL_CONFIG, (v) =>
        emailConfigSchema.parse(v),
      );
      const emailSecret = await readSetting(ctx, "emailAlertSecret", "", (v) =>
        typeof v === "string" ? v : "",
      );
      const emailLogs = await readSetting(ctx, "emailAlertLogs", [] as EmailLogEntry[], (v) =>
        emailLogSchema.parse(v),
      );
      const cycleTags = await readSetting(
        ctx,
        "cycleTags",
        {} as Record<string, string>,
        (v) => z.record(z.string(), z.string()).parse(v),
      );
      return {
        trades: tradeRows.map((r) => ({
          id: r.id,
          market: r.market,
          side: r.side,
          symbol: r.symbol,
          name: r.name,
          price: r.price,
          quantity: r.quantity,
          fee: r.fee,
          tradeDate: r.tradeDate,
          reason: r.reason,
          strategy: r.strategy,
          emotion: r.emotion,
        })),
        reviews: reviewRows.map((r) => ({
          id: r.id,
          reviewDate: r.reviewDate,
          market: r.market,
          title: r.title,
          content: r.content,
        })),
        quotes: quoteRows.map((r) => ({
          market: r.market,
          symbol: r.symbol,
          currentPrice: r.currentPrice,
          changePct: r.changePct,
          prevClose: r.prevClose,
          source: r.source,
          isManual: r.isManual,
          updatedAt: r.updatedAt.toISOString(),
        })),
        plans: planRows.map((r) => ({
          id: r.id,
          market: r.market,
          symbol: r.symbol,
          name: r.name,
          maxAmount: r.maxAmount,
          maxShares: r.maxShares,
          maxPct: r.maxPct,
          totalCapital: r.totalCapital,
          stopPrice: r.stopPrice,
          maxLossAmount: r.maxLossAmount,
          maxLossPct: r.maxLossPct,
          stopNote: r.stopNote,
          logic: r.logic,
          status: r.status,
          takeProfits: parsePlanSteps(r.takeProfits, takeProfitSchema),
          addSteps: parsePlanSteps(r.addSteps, addStepSchema),
          alertEnabled: r.alertEnabled,
          stopAlertedAt: r.stopAlertedAt,
          stopAlertFailCount: r.stopAlertFailCount,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
        profiles: profileRows.map((r) => ({
          id: r.id,
          market: r.market,
          symbol: r.symbol,
          name: r.name,
          category: r.category,
          whatBuy: r.whatBuy,
          whyBuy: r.whyBuy,
          howEarn: r.howEarn,
          growthSpeed: r.growthSpeed,
          growthNote: r.growthNote,
          understandLevel: r.understandLevel,
          note: r.note,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
        dividends: dividendRows.map((r) => ({
          id: r.id,
          market: r.market,
          symbol: r.symbol,
          name: r.name,
          amount: r.amount,
          dividendDate: r.dividendDate,
          note: r.note,
        })),
        watchlist: watchlistRows.map((r) => ({
          id: r.id,
          market: r.market,
          symbol: r.symbol,
          name: r.name,
          groupKey: r.groupKey,
          targetPct: r.targetPct,
          amount: r.amount,
          whyBuy: r.whyBuy,
          buyCondition: r.buyCondition,
          sortOrder: r.sortOrder,
        })),
        cycleTags,
        emailAlerts: {
          config: { ...emailConfig, hasPassword: emailSecret.length > 0 },
          logs: emailLogs,
        },
        checklist,
        calcDefaults,
      };
    },
  }),

  addTrade: defineAction({
    description: "新增一笔买入或卖出交易记录。",
    request: z.object(tradeFields),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .insert(schema.trades)
        .values({ ...args, symbol: args.symbol.toUpperCase() })
        .returning({ id: schema.trades.id });
      if (!row) throw new Error("保存失败，请重试");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updateTrade: defineAction({
    description: "修改一笔已有的交易记录。",
    request: z.object({ id: z.number().int().positive(), ...tradeFields }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const { id, ...fields } = args;
      await db
        .update(schema.trades)
        .set({ ...fields, symbol: fields.symbol.toUpperCase(), updatedAt: new Date() })
        .where(eq(schema.trades.id, id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  recognizeTradeImage: defineAction({
    description:
      "识别一张成交记录截图（同花顺/富途等）里的交易：方向、标的代码与名称、价格、数量、日期、费用，多笔逐条返回；看不清的字段返回空，不编造。只识别不保存，用户在预览卡确认后才落库。",
    request: z.object({
      dataBase64: z.string().min(100).max(12_000_000, "图片太大了，请换一张小一点的截图"),
      mimeType: z.string().max(40),
      today: dateSchema,
    }),
    response: z.object({
      trades: z.array(
        z.object({
          side: z.enum(["buy", "sell"]).nullable(),
          market: marketSchema.nullable(),
          symbol: z.string().nullable(),
          name: z.string().nullable(),
          price: z.number().nullable(),
          quantity: z.number().nullable(),
          lots: z.number().nullable(),
          fee: z.number().nullable(),
          tradeDate: z.string().nullable(),
          note: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      if (args.mimeType !== "image/jpeg" && args.mimeType !== "image/png")
        throw new Error("只支持 JPG / PNG 图片，请换一张截图再试");
      const recognizedTrade = z.object({
        side: z
          .enum(["buy", "sell"])
          .nullable()
          .describe("买入为 buy，卖出为 sell；图上看不出方向时为 null"),
        market: marketSchema
          .nullable()
          .describe("A股为 A，港股为 HK，美股为 US；判断不了为 null"),
        symbol: z
          .string()
          .nullable()
          .describe("标的代码原文，如 515450、00700、VOO、BRK.B；图上没有代码时为 null，不要根据名称猜代码"),
        name: z.string().nullable().describe("标的名称原文；没有时为 null"),
        price: z
          .number()
          .nullable()
          .describe("成交单价（每股价格，不是成交金额）；看不清为 null"),
        quantity: z
          .number()
          .nullable()
          .describe("成交股数（单位是股时填）；图上只写手数时这里为 null、lots 填手数"),
        lots: z.number().nullable().describe("成交手数（图上以手为单位时填），否则为 null"),
        fee: z
          .number()
          .nullable()
          .describe("手续费/佣金/税费合计金额；图上没有费用时为 null，不要估算"),
        tradeDate: z
          .string()
          .nullable()
          .describe("成交日期，格式 YYYY-MM-DD；图上只有月日时用今年，年份不明且可能跨年时为 null；完全没有日期为 null"),
        note: z
          .string()
          .describe("这笔里看不清或不确定的字段说明，没有则为空字符串"),
      });
      const recognizeSchema = z.object({ trades: z.array(recognizedTrade).max(30) });
      let result: z.infer<typeof recognizeSchema>;
      try {
        result = await ctx.inference.complete(
          `这是一张股票/基金成交记录截图（可能来自同花顺、富途、东方财富等交易软件）。请逐条提取图中的每一笔已成交交易。今天是 ${args.today}。\n` +
            "规则：只提取图上明确显示的已成交记录，不要把持仓、委托未成交、行情报价当成成交；" +
            "每个字段只填图上看得清的，看不清、被遮挡或图上没有的一律填 null 并在 note 里说明，绝不猜测或编造；" +
            "价格填每股成交价，不要填成交总金额；数量注意区分股与手；" +
            "同一笔成交在图上重复出现（列表+详情）只算一笔；图上没有任何成交记录时 trades 返回空数组。",
          {
            schema: recognizeSchema,
            images: [{ dataBase64: args.dataBase64, mimeType: args.mimeType }],
            timeout_secs: 120,
          },
        );
      } catch {
        throw new Error("图片识别失败，请换一张清晰的成交截图，或转手动填写");
      }
      const cleanNum = (v: number | null, allowZero = false) =>
        v !== null && Number.isFinite(v) && (allowZero ? v >= 0 : v > 0) && v <= 1e12 ? v : null;
      const trades = result.trades
        .map((t) => ({
          side: t.side,
          market: t.market,
          symbol: t.symbol?.trim().toUpperCase().slice(0, 20) || null,
          name: t.name?.trim().slice(0, 40) || null,
          price: cleanNum(t.price),
          quantity: cleanNum(t.quantity),
          lots: cleanNum(t.lots),
          fee: cleanNum(t.fee, true),
          tradeDate:
            t.tradeDate && /^\d{4}-\d{2}-\d{2}$/.test(t.tradeDate) ? t.tradeDate : null,
          note: t.note.trim().slice(0, 200),
        }))
        .filter(
          (t) =>
            t.symbol || t.name || t.side || t.price !== null || t.quantity !== null || t.lots !== null,
        );
      return { trades };
    },
  }),

  deleteTrade: defineAction({
    description: "删除一笔交易记录，持仓与统计随之重新计算。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.trades).where(eq(schema.trades.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setCycleTag: defineAction({
    description:
      "给一次已清仓周期设置标签（按该周期清仓那笔交易 id 标识），空标签表示清除；清仓明细列表的标签列显示它。",
    request: z.object({
      closingTradeId: z.number().int().positive(),
      tag: z.string().trim().max(40, "标签太长了"),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({ id: schema.trades.id })
        .from(schema.trades)
        .where(eq(schema.trades.id, args.closingTradeId));
      if (rows.length === 0) throw new Error("这笔清仓记录不存在了，刷新后再试");
      const cycleTags = await readSetting(
        ctx,
        "cycleTags",
        {} as Record<string, string>,
        (v) => z.record(z.string(), z.string()).parse(v),
      );
      cycleTags[String(args.closingTradeId)] = args.tag;
      await writeSetting(ctx, "cycleTags", cycleTags);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setQuote: defineAction({
    description:
      "为某只持仓股票设置手工现价（标注为手动、自动轮询不覆盖）；现价为 null 时清除手工价并恢复自动取价。",
    request: z.object({
      market: marketSchema,
      symbol: z.string().trim().min(1).max(20),
      currentPrice: z.number().positive("现价必须大于 0").max(1e9).nullable(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const symbol = args.symbol.toUpperCase();
      if (args.currentPrice === null) {
        await db
          .delete(schema.quotes)
          .where(and(eq(schema.quotes.market, args.market), eq(schema.quotes.symbol, symbol)));
      } else {
        // 手工改价保留已有昨收，当日盈亏参考仍可按昨收估算
        const existingRows = await db
          .select()
          .from(schema.quotes)
          .where(and(eq(schema.quotes.market, args.market), eq(schema.quotes.symbol, symbol)));
        const values = {
          market: args.market,
          symbol,
          currentPrice: args.currentPrice,
          changePct: null,
          prevClose: existingRows[0]?.prevClose ?? null,
          source: "手动",
          isManual: true,
          updatedAt: new Date(),
        };
        await db
          .insert(schema.quotes)
          .values(values)
          .onConflictDoUpdate({
            target: [schema.quotes.market, schema.quotes.symbol],
            set: values,
          });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  refreshQuotes: defineAction({
    description:
      "自动批量获取全部持仓与进行中交易计划标的的最新价并保存快照（新浪财经主源、Yahoo 备用），手工价不覆盖；刷新后检查计划档位价格是否到位并发送邮件提醒；非交易时段自动降频，force=true 时立即刷新；poll=true 为页面交易时段静默轮询（同花顺式增量：只取交易中的市场、价格没变不写库、返回取价时刻供页面更新时间跟到当前分钟）。",
    privileged: [privileged.sendSmtpEmail],
    request: z.object({ force: z.boolean().default(false), poll: z.boolean().default(false) }),
    response: z.object({
      refreshed: z.number(),
      failed: z.array(z.string()),
      skipped: z.boolean(),
      anyMarketOpen: z.boolean(),
      fetchedAt: z.string(),
      quotes: z.array(quoteOut),
      alertsSent: z.number(),
      alertsFailed: z.number(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const tradeRows = await db.select().from(schema.trades);
      const net = new Map<string, { market: MarketCode; symbol: string; qty: number }>();
      for (const t of tradeRows) {
        const key = `${t.market}|${t.symbol}`;
        const row = net.get(key) ?? { market: t.market, symbol: t.symbol, qty: 0 };
        row.qty += t.side === "buy" ? t.quantity : -t.quantity;
        net.set(key, row);
      }
      // 进行中计划的标的也取价：清仓后计划保留，加仓档到位仍要提醒
      const planRows = await db.select().from(schema.plans);
      for (const plan of planRows) {
        if (plan.status !== "active") continue;
        const key = `${plan.market}|${plan.symbol}`;
        if (!net.has(key)) net.set(key, { market: plan.market, symbol: plan.symbol, qty: 0 });
      }
      const watched = [...net.values()].filter(
        (r) => r.qty !== 0 || planRows.some((pl) => pl.status === "active" && pl.market === r.market && pl.symbol === r.symbol),
      );
      const anyMarketOpen = watched.some((r) => isMarketOpen(r.market));
      const fetchedAt = new Date().toISOString();
      if (watched.length === 0) {
        return {
          refreshed: 0, failed: [], skipped: false, anyMarketOpen, fetchedAt, quotes: [],
          alertsSent: 0, alertsFailed: 0,
        };
      }
      const existing = await db.select().from(schema.quotes);
      const existingMap = new Map(existing.map((q) => [`${q.market}|${q.symbol}`, q]));
      // 页面静默轮询只取交易中的市场（休市不取价）；手动/定时刷新取全部
      const targets = watched.filter(
        (r) =>
          !existingMap.get(`${r.market}|${r.symbol}`)?.isManual &&
          (!args.poll || isMarketOpen(r.market)),
      );
      if (args.poll && targets.length === 0) {
        return {
          refreshed: 0, failed: [], skipped: true, anyMarketOpen, fetchedAt, quotes: [],
          alertsSent: 0, alertsFailed: 0,
        };
      }
      // 非交易时段降频：快照还新（25 分钟内）且无缺失时跳过，定时任务每 5 分钟触发也只会约半小时真取一次
      if (!args.force && !anyMarketOpen) {
        const now = Date.now();
        const allFresh = targets.every((r) => {
          const q = existingMap.get(`${r.market}|${r.symbol}`);
          return q !== undefined && now - q.updatedAt.getTime() < 25 * 60_000;
        });
        if (allFresh) {
          const alerts = await runPlanAlertCheck(ctx);
          return {
            refreshed: 0, failed: [], skipped: true, anyMarketOpen, fetchedAt, quotes: [],
            alertsSent: alerts.sent, alertsFailed: alerts.failed,
          };
        }
      }
      const sina = await fetchSinaQuotes(targets, args.poll ? 3500 : 6000);
      let refreshed = 0;
      let wroteAny = false;
      const updatedQuotes: z.infer<typeof quoteOut>[] = [];
      const failed: string[] = [];
      for (const t of targets) {
        const key = `${t.market}|${t.symbol}`;
        const prev = existingMap.get(key);
        let quote = sina.get(key);
        let source = "新浪财经";
        if (!quote || quote.price === null) {
          // 轮询时新浪缺价的标的（如 BRK.B）备用源最多约 1 分钟试一次，
          // 避免每 4 秒打 Yahoo 被限流、拖慢整批增量合并
          const yahooDue =
            !args.poll || !prev || Date.now() - (lastYahooPollTry.get(key) ?? 0) > 60_000;
          if (yahooDue) {
            if (args.poll) lastYahooPollTry.set(key, Date.now());
            const y = await fetchYahooQuote(t.market, t.symbol);
            if (y && y.price !== null) {
              quote = y;
              source = "Yahoo Finance";
            }
          }
        }
        if (!quote || quote.price === null) {
          // 轮询时已有旧价就静默保留，不报失败（页面不闪「更新失败」）
          if (!(args.poll && prev)) failed.push(key);
          continue;
        }
        const fetchedNow = new Date();
        const changed =
          !prev ||
          prev.currentPrice !== quote.price ||
          prev.changePct !== quote.changePct ||
          prev.prevClose !== quote.prevClose;
        // 价格没变不写库：不触发平台向打开页面推送整包数据，
        // 页面零重渲染；返回值 updatedAt 用取价时刻，页面「更新时间」
        // 仍跟到当前分钟（同花顺式）。
        if (changed) {
          const values = {
            market: t.market,
            symbol: t.symbol,
            currentPrice: quote.price,
            changePct: quote.changePct,
            prevClose: quote.prevClose,
            source,
            isManual: false,
            updatedAt: fetchedNow,
          };
          await db
            .insert(schema.quotes)
            .values(values)
            .onConflictDoUpdate({
              target: [schema.quotes.market, schema.quotes.symbol],
              set: values,
            });
          wroteAny = true;
        }
        refreshed += 1;
        updatedQuotes.push({
          market: t.market,
          symbol: t.symbol,
          currentPrice: quote.price,
          changePct: quote.changePct,
          prevClose: quote.prevClose,
          source,
          isManual: false,
          updatedAt: fetchedNow.toISOString(),
        });
      }
      // 轮询且价格全没变时不跑提醒检查（无新穿越）；其余照常
      const alerts =
        args.poll && !wroteAny ? { sent: 0, failed: 0 } : await runPlanAlertCheck(ctx);
      // 不 invalidateQueries：客户端直接合并返回的报价，避免整包 getState 重拉与整页重渲染；
      // 提醒状态变化由客户端在 alertsSent/alertsFailed 非零时自行刷新
      return {
        refreshed, failed, skipped: false, anyMarketOpen, fetchedAt, quotes: updatedQuotes,
        alertsSent: alerts.sent, alertsFailed: alerts.failed,
      };
    },
  }),

  addReview: defineAction({
    description: "新增一篇复盘笔记。",
    request: z.object({
      reviewDate: dateSchema,
      market: z.string().trim().max(10).default(""),
      title: z.string().trim().max(80).default(""),
      content: z.string().trim().min(1, "请填写复盘内容").max(10000),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.insert(schema.reviews).values(args).returning({ id: schema.reviews.id });
      if (!row) throw new Error("保存失败，请重试");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updateReview: defineAction({
    description: "修改一篇复盘笔记。",
    request: z.object({
      id: z.number().int().positive(),
      reviewDate: dateSchema,
      market: z.string().trim().max(10).default(""),
      title: z.string().trim().max(80).default(""),
      content: z.string().trim().min(1, "请填写复盘内容").max(10000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const { id, ...fields } = args;
      await db
        .update(schema.reviews)
        .set({ ...fields, updatedAt: new Date() })
        .where(eq(schema.reviews.id, id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteReview: defineAction({
    description: "删除一篇复盘笔记。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.reviews).where(eq(schema.reviews.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveChecklist: defineAction({
    description: "保存交易前检查清单的勾选状态与自定义检查项。",
    request: checklistSchema,
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      await writeSetting(ctx, "checklist", args);
      // 不 invalidateQueries：客户端勾选走乐观更新+防抖保存，整页刷新
      // 反而会用旧状态回盖还没保存的勾选；下次打开页面自然读到最新值。
      return { ok: true };
    },
  }),

  searchSymbols: defineAction({
    description:
      "按代码、中文名、拼音首字母或英文名跨 A股/港股/美股联动查询标的候选（腾讯/东方财富/Yahoo 并行竞速、服务端缓存），先返回代码/名称/市场，现价由 getCandidateQuotes 异步补全。",
    request: z.object({ query: z.string().trim().min(1).max(40) }),
    response: z.object({
      status: z.enum(["ok", "empty", "error"]),
      source: z.string(),
      candidates: z.array(
        z.object({
          symbol: z.string(),
          name: z.string(),
          market: marketSchema,
          currency: z.string(),
          type: z.string(),
          exchange: z.string(),
          price: z.number().nullable(),
          changePct: z.number().nullable(),
          lotSize: z.number().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      return searchSymbols(args.query);
    },
  }),

  getQuote: defineAction({
    description: "查询某只 A股/港股/美股标的的最新价、当日涨跌与每手股数，用于选中候选后异步补全现价。",
    request: z.object({
      market: marketSchema,
      symbol: z.string().trim().min(1).max(20),
    }),
    response: z.object({
      price: z.number().nullable(),
      changePct: z.number().nullable(),
      lotSize: z.number().nullable(),
      source: z.string(),
      fetchedAt: z.string(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const symbol = args.symbol.toUpperCase();
      const [enriched] = await enrichCandidateQuotes([{ market: args.market, symbol }]);
      const fetchedAt = new Date().toISOString();
      if (enriched && enriched.price !== null) {
        return {
          price: enriched.price,
          changePct: enriched.changePct,
          lotSize: enriched.lotSize,
          source: enriched.source,
          fetchedAt,
        };
      }
      return {
        price: null,
        changePct: null,
        lotSize: enriched?.lotSize ?? null,
        source: "",
        fetchedAt,
      };
    },
  }),

  getCandidateQuotes: defineAction({
    description:
      "批量补全联想候选的现价、当日涨跌与港股每手股数（新浪财经批量行情，Yahoo 备用），候选先显示、价格异步补上。",
    request: z.object({
      items: z
        .array(
          z.object({
            market: marketSchema,
            symbol: z.string().trim().min(1).max(20),
          }),
        )
        .max(12),
    }),
    response: z.object({
      quotes: z.array(
        z.object({
          market: marketSchema,
          symbol: z.string(),
          price: z.number().nullable(),
          changePct: z.number().nullable(),
          lotSize: z.number().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const items = args.items.map((i) => ({ market: i.market, symbol: i.symbol.toUpperCase() }));
      const enriched = await enrichCandidateQuotes(items);
      return {
        quotes: enriched.map((q) => ({
          market: q.market,
          symbol: q.symbol,
          price: q.price,
          changePct: q.changePct,
          lotSize: q.lotSize,
        })),
      };
    },
  }),

  savePlan: defineAction({
    description:
      "保存某只标的（市场+代码）的交易计划：仓位上限、止盈档、下跌加仓阶梯、止损与持有逻辑；已有计划则更新。",
    request: z.object(planFields),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const values = {
        market: args.market,
        symbol: args.symbol.toUpperCase(),
        name: args.name,
        maxAmount: args.maxAmount,
        maxShares: args.maxShares,
        maxPct: args.maxPct,
        totalCapital: args.totalCapital,
        stopPrice: args.stopPrice,
        maxLossAmount: args.maxLossAmount,
        maxLossPct: args.maxLossPct,
        stopNote: args.stopNote,
        logic: args.logic,
        status: args.status,
        takeProfits: JSON.stringify(args.takeProfits),
        addSteps: JSON.stringify(args.addSteps),
        alertEnabled: args.alertEnabled,
        stopAlertedAt: args.stopAlertedAt,
        stopAlertFailCount: args.stopAlertFailCount,
        updatedAt: new Date(),
      };
      const [row] = await db
        .insert(schema.plans)
        .values(values)
        .onConflictDoUpdate({
          target: [schema.plans.market, schema.plans.symbol],
          set: values,
        })
        .returning({ id: schema.plans.id });
      if (!row) throw new Error("保存失败，请重试");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  deletePlan: defineAction({
    description: "删除某只标的的交易计划（交易记录与持仓不受影响）。",
    request: z.object({
      market: marketSchema,
      symbol: z.string().trim().min(1).max(20),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.plans)
        .where(
          and(eq(schema.plans.market, args.market), eq(schema.plans.symbol, args.symbol.toUpperCase())),
        );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveSymbolProfile: defineAction({
    description:
      "保存某只标的（市场+代码）的投资画像：六分类（缓慢/稳定/快速增长、周期性、困境反转、资产富余）与五问（买的是什么、为什么买、靠什么赚钱、增长快不快、懂不懂这个生意）；已有画像则更新，清仓后保留。",
    request: z.object(profileFields),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const values = {
        market: args.market,
        symbol: args.symbol.toUpperCase(),
        name: args.name,
        category: args.category,
        whatBuy: args.whatBuy,
        whyBuy: args.whyBuy,
        howEarn: args.howEarn,
        growthSpeed: args.growthSpeed,
        growthNote: args.growthNote,
        understandLevel: args.understandLevel,
        note: args.note,
        updatedAt: new Date(),
      };
      const [row] = await db
        .insert(schema.symbolProfiles)
        .values(values)
        .onConflictDoUpdate({
          target: [schema.symbolProfiles.market, schema.symbolProfiles.symbol],
          set: values,
        })
        .returning({ id: schema.symbolProfiles.id });
      if (!row) throw new Error("保存失败，请重试");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  addDividend: defineAction({
    description: "为某只标的手动记一笔分红（日期+金额），计入该标的详情页的总收益。",
    request: z.object(dividendFields),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .insert(schema.dividends)
        .values({ ...args, symbol: args.symbol.toUpperCase() })
        .returning({ id: schema.dividends.id });
      if (!row) throw new Error("保存失败，请重试");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  deleteDividend: defineAction({
    description: "删除一笔手动记录的分红。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.dividends).where(eq(schema.dividends.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveWatchlistItem: defineAction({
    description:
      "添加或编辑想买清单里的一只标的：目标仓位、打算买金额、角色分组（压舱打底/增长引擎/防御弹药/卫星观察），以及用户自填的为什么买、什么条件买；id 为空表示新增。",
    request: z.object({
      id: z.number().int().positive().nullable(),
      ...watchlistFields,
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const symbol = args.symbol.toUpperCase();
      if (symbol && !args.market) throw new Error("填了代码请同时选择市场（A股/港股/美股）");
      const values = {
        market: symbol ? args.market : null,
        symbol,
        name: args.name,
        groupKey: args.groupKey,
        targetPct: args.targetPct,
        amount: args.amount,
        whyBuy: args.whyBuy,
        buyCondition: args.buyCondition,
        updatedAt: new Date(),
      };
      if (args.id !== null) {
        const existing = await db
          .select()
          .from(schema.watchlist)
          .where(eq(schema.watchlist.id, args.id));
        const prev = existing[0];
        if (!prev) throw new Error("这只标的不在了，刷新后再试");
        // 换了分组就排到新分组末尾，同组编辑保持原位置
        let sortOrder = prev.sortOrder;
        if (prev.groupKey !== args.groupKey) {
          const siblings = await db
            .select()
            .from(schema.watchlist)
            .where(eq(schema.watchlist.groupKey, args.groupKey));
          sortOrder = siblings.reduce((m, r) => Math.max(m, r.sortOrder), 0) + 1;
        }
        await db
          .update(schema.watchlist)
          .set({ ...values, sortOrder })
          .where(eq(schema.watchlist.id, args.id));
        ctx.invalidateQueries();
        return { id: args.id };
      }
      const siblings = await db
        .select()
        .from(schema.watchlist)
        .where(eq(schema.watchlist.groupKey, args.groupKey));
      const sortOrder = siblings.reduce((m, r) => Math.max(m, r.sortOrder), 0) + 1;
      const [row] = await db
        .insert(schema.watchlist)
        .values({ ...values, sortOrder })
        .returning({ id: schema.watchlist.id });
      if (!row) throw new Error("保存失败，请重试");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  deleteWatchlistItem: defineAction({
    description: "从想买清单删除一只标的。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.watchlist).where(eq(schema.watchlist.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  reorderWatchlist: defineAction({
    description:
      "保存想买清单拖动排序后的完整顺序：按传入数组顺序逐组重排 sortOrder，groupKey 可与原来不同（拖到其他分组即换组）；必须包含清单全部标的且不重复。",
    request: z.object({
      items: z
        .array(
          z.object({
            id: z.number().int().positive(),
            groupKey: watchlistGroupSchema,
          }),
        )
        .max(500),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const existing = await db.select({ id: schema.watchlist.id }).from(schema.watchlist);
      const existingIds = new Set(existing.map((r) => r.id));
      const seen = new Set<number>();
      for (const item of args.items) {
        if (seen.has(item.id) || !existingIds.has(item.id))
          throw new Error("清单顺序已变化，刷新后再拖");
        seen.add(item.id);
      }
      if (seen.size !== existingIds.size)
        throw new Error("清单顺序已变化，刷新后再拖");
      const perGroup = new Map<string, number>();
      const now = new Date();
      for (const item of args.items) {
        const next = (perGroup.get(item.groupKey) ?? 0) + 1;
        perGroup.set(item.groupKey, next);
        await db
          .update(schema.watchlist)
          .set({ groupKey: item.groupKey, sortOrder: next, updatedAt: now })
          .where(eq(schema.watchlist.id, item.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  seedWatchlist: defineAction({
    description:
      "想买清单为空时写入用户给定的初始清单（红利低波30%、标普500/纳指100/伯克希尔B各10%、短融ETF20%、黄金ETF10%、南方东西精选5%、豆粕ETF5%、恒生科技与创业板基金观察）；为什么买与什么条件买留空等用户填。清单已有内容时不做任何事。",
    request: z.object({}),
    response: z.object({ seeded: z.boolean(), count: z.number() }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const existing = await db.select({ id: schema.watchlist.id }).from(schema.watchlist);
      if (existing.length > 0) return { seeded: false, count: existing.length };
      const presets: {
        market: "A" | "HK" | "US" | null;
        symbol: string;
        name: string;
        groupKey: "ballast" | "growth" | "defense" | "satellite";
        targetPct: number | null;
      }[] = [
        { market: "A", symbol: "515450", name: "红利低波", groupKey: "ballast", targetPct: 30 },
        { market: "US", symbol: "VOO", name: "标普500", groupKey: "growth", targetPct: 10 },
        { market: "US", symbol: "QQQM", name: "纳指100", groupKey: "growth", targetPct: 10 },
        { market: "US", symbol: "BRK.B", name: "伯克希尔B", groupKey: "growth", targetPct: 10 },
        { market: null, symbol: "", name: "短融ETF", groupKey: "defense", targetPct: 20 },
        { market: "A", symbol: "518880", name: "黄金ETF", groupKey: "defense", targetPct: 10 },
        { market: null, symbol: "", name: "南方东西精选", groupKey: "satellite", targetPct: 5 },
        { market: null, symbol: "", name: "豆粕ETF", groupKey: "satellite", targetPct: 5 },
        { market: null, symbol: "", name: "恒生科技", groupKey: "satellite", targetPct: null },
        { market: null, symbol: "", name: "创业板基金", groupKey: "satellite", targetPct: null },
      ];
      const perGroup = new Map<string, number>();
      for (const p of presets) {
        const next = (perGroup.get(p.groupKey) ?? 0) + 1;
        perGroup.set(p.groupKey, next);
        await db.insert(schema.watchlist).values({
          ...p,
          amount: null,
          whyBuy: "",
          buyCondition: "",
          sortOrder: next,
        });
      }
      ctx.invalidateQueries();
      return { seeded: true, count: presets.length };
    },
  }),

  getDailyCloses: defineAction({
    description:
      "获取某只标的自建仓日以来的日收盘价序列（A股新浪日K优先、Yahoo Finance 备用；港股/美股 Yahoo），取不到时返回空序列，不编造行情。",
    request: z.object({
      market: marketSchema,
      symbol: z.string().trim().min(1).max(20),
      fromDate: dateSchema,
    }),
    response: z.object({
      points: z.array(z.object({ date: z.string(), close: z.number() })),
      source: z.string(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      return fetchDailyCloses(args.market, args.symbol.toUpperCase(), args.fromDate);
    },
  }),

  getBenchmarkCloses: defineAction({
    description:
      "获取对应市场大盘指数（A股沪深300、港股恒生指数、美股标普500）自指定日期以来的日收盘序列，用于已清仓盈亏明细的同期大盘对照；取不到时返回空序列，不编造行情。",
    request: z.object({
      market: marketSchema,
      fromDate: dateSchema,
    }),
    response: z.object({
      points: z.array(z.object({ date: z.string(), close: z.number() })),
      source: z.string(),
      indexName: z.string(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      return fetchBenchmarkCloses(args.market, args.fromDate);
    },
  }),

  executePlanStep: defineAction({
    description:
      "执行交易计划的某一档（减仓档记卖出、加仓档记买入）：按实际成交价与数量新增交易记录，并自动把该档标记已执行、关联这笔交易。",
    request: z.object({
      market: marketSchema,
      symbol: z.string().trim().min(1).max(20),
      kind: z.enum(["tp", "add"]),
      stepId: z.string().min(1).max(40),
      price: z.number().positive("成交价必须大于 0").max(1e9),
      quantity: z.number().positive("数量必须大于 0").max(1e12),
      fee: z.number().min(0, "费用不能为负").max(1e9).default(0),
      tradeDate: dateSchema,
    }),
    response: z.object({ tradeId: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const symbol = args.symbol.toUpperCase();
      const [plan] = await db
        .select()
        .from(schema.plans)
        .where(and(eq(schema.plans.market, args.market), eq(schema.plans.symbol, symbol)));
      if (!plan) throw new Error("这只标的还没有交易计划");
      const takeProfits = parsePlanSteps(plan.takeProfits, takeProfitSchema);
      const addSteps = parsePlanSteps(plan.addSteps, addStepSchema);
      const steps = args.kind === "tp" ? takeProfits : addSteps;
      const step = steps.find((s) => s.id === args.stepId);
      if (!step) throw new Error("这一档已不在计划里，请刷新后重试");
      if (step.executed) throw new Error("这一档已经执行过了");
      const [trade] = await db
        .insert(schema.trades)
        .values({
          market: args.market,
          side: args.kind === "add" ? "buy" : "sell",
          symbol,
          name: plan.name,
          price: args.price,
          quantity: args.quantity,
          fee: args.fee,
          tradeDate: args.tradeDate,
          reason: `按交易计划${args.kind === "add" ? "加仓" : "减仓"}档执行`,
          strategy: args.kind === "add" ? "计划加仓" : "计划减仓",
          emotion: "",
        })
        .returning({ id: schema.trades.id });
      if (!trade) throw new Error("保存失败，请重试");
      const mark = <T extends { id: string }>(rows: T[]) =>
        rows.map((r) =>
          r.id === args.stepId
            ? {
                ...r,
                executed: true,
                executedDate: args.tradeDate,
                executedTradeId: trade.id,
                executedPrice: args.price,
                executedShares: args.quantity,
              }
            : r,
        );
      await db
        .update(schema.plans)
        .set({
          takeProfits: JSON.stringify(args.kind === "tp" ? mark(takeProfits) : takeProfits),
          addSteps: JSON.stringify(args.kind === "add" ? mark(addSteps) : addSteps),
          updatedAt: new Date(),
        })
        .where(eq(schema.plans.id, plan.id));
      ctx.invalidateQueries();
      return { tradeId: trade.id };
    },
  }),

  markPlanStep: defineAction({
    description:
      "仅标记交易计划某档已执行（已在别处记录、不新增交易），或撤销某档的执行状态；撤销时可选择同时删除关联的交易记录。",
    request: z.object({
      market: marketSchema,
      symbol: z.string().trim().min(1).max(20),
      kind: z.enum(["tp", "add"]),
      stepId: z.string().min(1).max(40),
      executed: z.boolean(),
      date: dateSchema,
      deleteLinkedTrade: z.boolean().default(false),
    }),
    response: z.object({ ok: z.boolean(), deletedTrade: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const symbol = args.symbol.toUpperCase();
      const [plan] = await db
        .select()
        .from(schema.plans)
        .where(and(eq(schema.plans.market, args.market), eq(schema.plans.symbol, symbol)));
      if (!plan) throw new Error("这只标的还没有交易计划");
      const takeProfits = parsePlanSteps(plan.takeProfits, takeProfitSchema);
      const addSteps = parsePlanSteps(plan.addSteps, addStepSchema);
      const steps = args.kind === "tp" ? takeProfits : addSteps;
      const step = steps.find((s) => s.id === args.stepId);
      if (!step) throw new Error("这一档已不在计划里，请刷新后重试");
      let deletedTrade = false;
      if (!args.executed && args.deleteLinkedTrade && step.executedTradeId !== null) {
        await db.delete(schema.trades).where(eq(schema.trades.id, step.executedTradeId));
        deletedTrade = true;
      }
      const patch = <T extends { id: string }>(rows: T[]) =>
        rows.map((r) =>
          r.id === args.stepId
            ? args.executed
              ? {
                  ...r,
                  executed: true,
                  executedDate: args.date,
                  executedTradeId: null,
                  executedPrice: null,
                  executedShares: null,
                }
              : {
                  ...r,
                  executed: false,
                  executedDate: null,
                  executedTradeId: null,
                  executedPrice: null,
                  executedShares: null,
                }
            : r,
        );
      await db
        .update(schema.plans)
        .set({
          takeProfits: JSON.stringify(args.kind === "tp" ? patch(takeProfits) : takeProfits),
          addSteps: JSON.stringify(args.kind === "add" ? patch(addSteps) : addSteps),
          updatedAt: new Date(),
        })
        .where(eq(schema.plans.id, plan.id));
      ctx.invalidateQueries();
      return { ok: true, deletedTrade };
    },
  }),

  saveEmailConfig: defineAction({
    description:
      "保存邮件提醒配置（收件邮箱、SMTP 服务器/端口/加密、发件账号与全局开关）；授权码只存服务端、永不回显，留空表示不修改已保存的授权码。",
    request: z.object({
      enabled: z.boolean(),
      to: z.string().trim().max(255),
      host: z.string().trim().max(255),
      port: z.number().int().min(1).max(65535),
      secure: z.boolean(),
      user: z.string().trim().max(255),
      from: z.string().trim().max(255),
      password: z.string().max(512).default(""),
      clearPassword: z.boolean().default(false),
    }),
    response: z.object({ ok: z.boolean(), hasPassword: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (args.to && !emailRe.test(args.to)) throw new Error("收件邮箱格式不对");
      if (args.from && !emailRe.test(args.from)) throw new Error("发件地址格式不对");
      if (args.host && /[\s/:]/.test(args.host)) throw new Error("SMTP 服务器只填域名，如 smtp.qq.com");
      const { password, clearPassword, ...config } = args;
      await writeSetting(ctx, "emailAlertConfig", config);
      if (clearPassword) await writeSetting(ctx, "emailAlertSecret", "");
      else if (password) await writeSetting(ctx, "emailAlertSecret", password);
      const secret = await readSetting(ctx, "emailAlertSecret", "", (v) =>
        typeof v === "string" ? v : "",
      );
      ctx.invalidateQueries();
      return { ok: true, hasPassword: secret.length > 0 };
    },
  }),

  sendTestEmail: defineAction({
    description:
      "用当前邮件提醒配置（表单未保存的值优先，授权码留空则用已保存的）发送一封测试邮件，真实验证 SMTP 连通与授权码，结果记入发送日志。",
    privileged: [privileged.sendSmtpEmail],
    request: z.object({
      to: z.string().trim().max(255),
      host: z.string().trim().max(255),
      port: z.number().int().min(1).max(65535),
      secure: z.boolean(),
      user: z.string().trim().max(255),
      from: z.string().trim().max(255),
      password: z.string().max(512).default(""),
    }),
    response: z.object({ ok: z.boolean(), detail: z.string() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const saved = await readSetting(ctx, "emailAlertConfig", DEFAULT_EMAIL_CONFIG, (v) =>
        emailConfigSchema.parse(v),
      );
      const secret = await readSetting(ctx, "emailAlertSecret", "", (v) =>
        typeof v === "string" ? v : "",
      );
      const config: EmailConfig = {
        enabled: saved.enabled,
        to: args.to || saved.to,
        host: args.host || saved.host,
        port: args.port,
        secure: args.secure,
        user: args.user || saved.user,
        from: args.from || saved.from,
      };
      const password = args.password || secret;
      const missing = [
        !config.to && "收件邮箱",
        !config.host && "SMTP 服务器",
        !config.user && "发件账号",
        !password && "授权码",
      ].filter(Boolean);
      if (missing.length > 0) {
        return { ok: false, detail: `还没填完整：缺${missing.join("、")}` };
      }
      let ok = false;
      let detail = "";
      try {
        const result = await ctx.executePrivileged(privileged.sendSmtpEmail, {
          host: config.host,
          port: config.port,
          secure: config.secure,
          user: config.user,
          password,
          from: config.from || config.user,
          to: config.to,
          subject: "【股票交易工作台】邮件提醒测试",
          text: [
            "这是一封测试邮件，说明邮件提醒配置可用。",
            "",
            "之后交易计划的加仓档、减仓档或止损线价格到位时，会自动发邮件提醒到这个邮箱。",
          ].join("\n"),
        });
        ok = result.ok;
        detail = result.detail;
      } catch (e) {
        detail = e instanceof Error ? e.message : String(e);
      }
      await appendEmailLogs(ctx, [
        {
          at: new Date().toISOString(),
          market: "",
          symbol: "",
          name: "",
          stepLabel: "测试邮件",
          ok,
          detail: ok ? `已发送到 ${config.to}` : detail.slice(0, 300),
        },
      ]);
      ctx.invalidateQueries();
      return { ok, detail };
    },
  }),

  resetStepAlert: defineAction({
    description:
      "重置交易计划某档（或止损线）的邮件提醒状态，价格仍到位时下次检查会重新发送提醒。",
    request: z.object({
      market: marketSchema,
      symbol: z.string().trim().min(1).max(20),
      kind: z.enum(["tp", "add", "stop"]),
      stepId: z.string().min(1).max(40).nullable().default(null),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const symbol = args.symbol.toUpperCase();
      const [plan] = await db
        .select()
        .from(schema.plans)
        .where(and(eq(schema.plans.market, args.market), eq(schema.plans.symbol, symbol)));
      if (!plan) throw new Error("这只标的还没有交易计划");
      const clear = <T extends { id: string }>(rows: T[]) =>
        rows.map((r) => (r.id === args.stepId ? { ...r, alertedAt: null, alertFailCount: 0 } : r));
      await db
        .update(schema.plans)
        .set({
          takeProfits: JSON.stringify(
            args.kind === "tp" ? clear(parsePlanSteps(plan.takeProfits, takeProfitSchema)) : parsePlanSteps(plan.takeProfits, takeProfitSchema),
          ),
          addSteps: JSON.stringify(
            args.kind === "add" ? clear(parsePlanSteps(plan.addSteps, addStepSchema)) : parsePlanSteps(plan.addSteps, addStepSchema),
          ),
          stopAlertedAt: args.kind === "stop" ? null : plan.stopAlertedAt,
          stopAlertFailCount: args.kind === "stop" ? 0 : plan.stopAlertFailCount,
          updatedAt: new Date(),
        })
        .where(eq(schema.plans.id, plan.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveCalcDefaults: defineAction({
    description: "保存各市场的仓位计算默认值（总资金、单笔风险比例、每手股数、单票仓位上限）。",
    request: z.object({ calcDefaults: calcDefaultsSchema }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      await writeSetting(ctx, "calcDefaults", args.calcDefaults);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;

/* ---------- 标的联动查询（公开行情源，免费无 key） ----------
   速度优先（2026-12-23 实测：东方财富搜索 1.5–4.3s、腾讯 smartbox
   0.8–1.3s、Yahoo 搜索 0.4–1.1s 但不支持中文、新浪行情 0.6–1.3s）：
   腾讯 smartbox / 东方财富 / Yahoo 三源并行竞速，谁先返回非空候选
   先用谁（高优先级源有 400ms 宽限合并），2 秒封顶；候选不等现价
   补全就返回，现价/涨跌/港股每手由 enrichCandidateQuotes 异步补。
   搜索结果服务端缓存 15 分钟（同关键词秒回），港股每手长期缓存，
   候选现价缓存 20 秒。任一源失败都降级，绝不编造，可手动填写。 */

type MarketCode = "A" | "HK" | "US";

interface SymbolCandidate {
  symbol: string;
  name: string;
  market: MarketCode;
  currency: string;
  type: string;
  exchange: string;
  price: number | null;
  changePct: number | null;
  lotSize: number | null;
}

const CURRENCY: Record<MarketCode, string> = { A: "CNY", HK: "HKD", US: "USD" };
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

async function fetchWithTimeout(url: string, ms: number, headers: Record<string, string> = {}): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": UA, ...headers } });
  } finally {
    clearTimeout(timer);
  }
}

/** 页面轮询时新浪缺价标的的 Yahoo 备用源尝试时刻（约 1 分钟一次）。 */
const lastYahooPollTry = new Map<string, number>();

/** 各市场常规交易时段（不含节假日判断，仅用于轮询频率与降频）。 */
function isMarketOpen(market: MarketCode, now = new Date()): boolean {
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

function sinaCode(market: MarketCode, symbol: string): string {
  if (market === "HK") return `hk${symbol.padStart(5, "0")}`;
  // 伯克希尔B 等类别股：新浪代码去点（gb_brkb），Yahoo 用连字符（BRK-B）
  if (market === "US") return `gb_${symbol.toLowerCase().replace(/\./g, "")}`;
  if (/^920/.test(symbol) || /^[48]/.test(symbol)) return `bj${symbol}`;
  if (/^[659]/.test(symbol)) return `sh${symbol}`;
  return `sz${symbol}`;
}

interface QuoteVal {
  price: number | null;
  changePct: number | null;
  prevClose: number | null;
}

async function fetchSinaQuotes(
  items: { market: MarketCode; symbol: string }[],
  timeoutMs = 6000,
): Promise<Map<string, QuoteVal>> {
  const out = new Map<string, QuoteVal>();
  if (items.length === 0) return out;
  try {
    const codes = items.map((i) => sinaCode(i.market, i.symbol)).join(",");
    const res = await fetchWithTimeout(`https://hq.sinajs.cn/list=${codes}`, timeoutMs, {
      Referer: "https://finance.sina.com.cn/",
    });
    if (!res.ok) return out;
    const buf = await res.arrayBuffer();
    let text: string;
    try {
      text = new TextDecoder("gbk").decode(buf);
    } catch {
      text = new TextDecoder().decode(buf);
    }
    const byCode = new Map<string, string[]>();
    for (const m of text.matchAll(/hq_str_([^=]+)="([^"]*)"/g)) {
      if (m[1] && m[2]) byCode.set(m[1], m[2].split(","));
    }
    for (const item of items) {
      const f = byCode.get(sinaCode(item.market, item.symbol));
      if (!f || f.length < 4) continue;
      const num = (i: number) => {
        const n = Number(f[i]);
        return Number.isFinite(n) && n !== 0 ? n : null;
      };
      let price: number | null = null;
      let changePct: number | null = null;
      let prevClose: number | null = null;
      if (item.market === "A") {
        prevClose = num(2);
        price = num(3) ?? prevClose;
        if (num(3) !== null && prevClose !== null)
          changePct = ((num(3)! - prevClose) / prevClose) * 100;
      } else if (item.market === "HK") {
        prevClose = num(3);
        price = num(6) ?? prevClose;
        changePct = num(8);
      } else {
        price = num(1);
        changePct = num(2);
        // 美股新浪字段无直接昨收，由现价与涨跌幅反推
        if (price !== null && changePct !== null && changePct > -100)
          prevClose = price / (1 + changePct / 100);
      }
      if (price !== null)
        out.set(`${item.market}|${item.symbol}`, { price, changePct, prevClose });
    }
  } catch {
    /* 降级：无现价 */
  }
  return out;
}

function yahooSymbolOf(market: MarketCode, symbol: string): string {
  if (market === "HK") return `${symbol.replace(/^0+/, "").padStart(4, "0")}.HK`;
  if (market === "A")
    return `${symbol}.${sinaCode(market, symbol).startsWith("sh") ? "SS" : "SZ"}`;
  return symbol.replace(/\./g, "-");
}

/**
 * CNBC 批量美股报价（免费、无 key，2026-12-28 实测通）：新浪没有
 * BRK.B 等类别股（gb_brkb 价格恒 0），这类美股靠它兜底。
 * symbols 以 | 分隔，last/change/change_pct 为字符串。
 */
async function fetchCnbcQuotes(
  items: { market: MarketCode; symbol: string }[],
  timeoutMs = 3000,
): Promise<Map<string, QuoteVal>> {
  const out = new Map<string, QuoteVal>();
  const us = items.filter((i) => i.market === "US");
  if (us.length === 0) return out;
  try {
    const symbols = us.map((i) => encodeURIComponent(i.symbol)).join("|");
    const res = await fetchWithTimeout(
      `https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${symbols}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json`,
      timeoutMs,
      { "User-Agent": "Mozilla/5.0" },
    );
    if (!res.ok) return out;
    const json = (await res.json()) as {
      FormattedQuoteResult?: {
        FormattedQuote?: { symbol?: string; last?: string; change?: string; change_pct?: string }[];
      };
    };
    const bySymbol = new Map(
      (json.FormattedQuoteResult?.FormattedQuote ?? []).map((q) => [
        (q.symbol ?? "").toUpperCase(),
        q,
      ]),
    );
    for (const item of us) {
      const q = bySymbol.get(item.symbol.toUpperCase());
      if (!q) continue;
      const price = Number((q.last ?? "").replace(/,/g, ""));
      if (!Number.isFinite(price) || price === 0) continue;
      const pct = Number((q.change_pct ?? "").replace("%", ""));
      const change = Number((q.change ?? "").replace(/,/g, ""));
      out.set(`${item.market}|${item.symbol}`, {
        price,
        changePct: Number.isFinite(pct) ? pct : null,
        prevClose: Number.isFinite(change) ? price - change : null,
      });
    }
  } catch {
    /* 降级：无现价 */
  }
  return out;
}

async function fetchYahooQuote(
  market: MarketCode,
  symbol: string,
  timeoutMs = 6000,
): Promise<QuoteVal | null> {
  try {
    const ySymbol = yahooSymbolOf(market, symbol);
    const res = await fetchWithTimeout(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ySymbol)}?range=1d&interval=1d`,
      timeoutMs,
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      chart?: { result?: { meta?: { regularMarketPrice?: number; chartPreviousClose?: number } }[] };
    };
    const meta = json.chart?.result?.[0]?.meta;
    const price = typeof meta?.regularMarketPrice === "number" ? meta.regularMarketPrice : null;
    if (price === null) return null;
    const prev = typeof meta?.chartPreviousClose === "number" ? meta.chartPreviousClose : null;
    return {
      price,
      changePct: prev ? ((price - prev) / prev) * 100 : null,
      prevClose: prev,
    };
  } catch {
    return null;
  }
}

/* ---------- 日收盘序列 ----------
   A股新浪日K优先、Yahoo 备用；港股/美股 Yahoo。起点为建仓日前 14 天。
   取不到返回空序列，不编造行情。结果内存缓存 10 分钟。
   （详情页「查看BS点」入口已于 2026-12-24 按用户要求移除，
   此 action 保留供查询日收盘序列。） */

interface DailyClose {
  date: string;
  close: number;
}

const dailyCloseCache = new Map<string, { at: number; points: DailyClose[]; source: string }>();
const DAILY_CLOSE_TTL_MS = 10 * 60_000;

function shiftDateStr(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function fetchSinaDailyCloses(symbol: string, fromDate: string): Promise<DailyClose[]> {
  return fetchSinaDailyClosesRaw(sinaCode("A", symbol), fromDate);
}

async function fetchSinaDailyClosesRaw(sinaSymbol: string, fromDate: string): Promise<DailyClose[]> {
  try {
    const start = shiftDateStr(fromDate, -14);
    const days = Math.ceil((Date.now() - new Date(`${start}T00:00:00Z`).getTime()) / 86_400_000);
    const datalen = Math.min(1000, Math.max(30, days + 30));
    const res = await fetchWithTimeout(
      `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${sinaSymbol}&scale=240&ma=no&datalen=${datalen}`,
      6000,
      { Referer: "https://finance.sina.com.cn/" },
    );
    if (!res.ok) return [];
    const json = (await res.json()) as { day?: string; close?: string }[] | null;
    if (!Array.isArray(json)) return [];
    return json
      .map((r) => ({ date: r.day ?? "", close: Number(r.close) }))
      .filter((p) => p.date >= start && Number.isFinite(p.close) && p.close > 0);
  } catch {
    return [];
  }
}

async function fetchYahooDailyCloses(
  market: MarketCode,
  symbol: string,
  fromDate: string,
): Promise<DailyClose[]> {
  return fetchYahooDailyClosesRaw(market, yahooSymbolOf(market, symbol), fromDate);
}

async function fetchYahooDailyClosesRaw(
  market: MarketCode,
  ySymbol: string,
  fromDate: string,
): Promise<DailyClose[]> {
  try {
    const start = shiftDateStr(fromDate, -14);
    const period1 = Math.floor(new Date(`${start}T00:00:00Z`).getTime() / 1000);
    const period2 = Math.floor(Date.now() / 1000) + 86_400;
    const res = await fetchWithTimeout(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ySymbol)}?period1=${period1}&period2=${period2}&interval=1d`,
      6000,
    );
    if (!res.ok) return [];
    const json = (await res.json()) as {
      chart?: {
        result?: {
          meta?: { exchangeTimezoneName?: string };
          timestamp?: number[];
          indicators?: { quote?: { close?: (number | null)[] }[] };
        }[];
      };
    };
    const result = json.chart?.result?.[0];
    const timestamps = result?.timestamp ?? [];
    const closes = result?.indicators?.quote?.[0]?.close ?? [];
    const tz =
      result?.meta?.exchangeTimezoneName ??
      (market === "US" ? "America/New_York" : "Asia/Shanghai");
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const points: DailyClose[] = [];
    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i];
      const close = closes[i];
      if (ts === undefined || typeof close !== "number" || !Number.isFinite(close) || close <= 0)
        continue;
      const date = fmt.format(new Date(ts * 1000));
      if (date >= start) points.push({ date, close });
    }
    return points;
  } catch {
    return [];
  }
}

async function fetchDailyCloses(
  market: MarketCode,
  symbol: string,
  fromDate: string,
): Promise<{ points: DailyClose[]; source: string }> {
  const key = `${market}|${symbol}|${fromDate}`;
  const cached = dailyCloseCache.get(key);
  if (cached && Date.now() - cached.at < DAILY_CLOSE_TTL_MS)
    return { points: cached.points, source: cached.source };
  let points: DailyClose[] = [];
  let source = "";
  if (market === "A") {
    points = await fetchSinaDailyCloses(symbol, fromDate);
    if (points.length > 0) source = "新浪财经日K";
  }
  if (points.length === 0) {
    points = await fetchYahooDailyCloses(market, symbol, fromDate);
    if (points.length > 0) source = "Yahoo Finance 日线";
  }
  // 超长持有期抽稀到约 700 点，保留最后一点，标记按日期定位不受影响
  if (points.length > 700) {
    const stride = Math.ceil(points.length / 700);
    const thinned = points.filter((_, i) => i % stride === 0);
    const last = points[points.length - 1];
    if (last && thinned[thinned.length - 1] !== last) thinned.push(last);
    points = thinned;
  }
  if (points.length > 0) dailyCloseCache.set(key, { at: Date.now(), points, source });
  return { points, source };
}

/* ---------- 大盘指数日收盘（同期大盘对照） ----------
   A股沪深300：新浪日K sh000300 优先、Yahoo 000300.SS 备用；
   港股恒生指数：腾讯日K hkHSI 优先、Yahoo ^HSI 备用；
   美股标普500：新浪美股日K .INX 优先、Yahoo ^GSPC 备用。
   2026-12-24 实测三条主源均可达（Yahoo 当时 429，仅作备用）。
   取不到返回空序列，页面显示 —，不编造。内存缓存 10 分钟。 */

const BENCHMARK_INDEX: Record<MarketCode, string> = {
  A: "沪深300",
  HK: "恒生指数",
  US: "标普500",
};

async function fetchTencentHkIndexDaily(fromDate: string): Promise<DailyClose[]> {
  try {
    const start = shiftDateStr(fromDate, -14);
    const end = shiftDateStr(new Date().toISOString().slice(0, 10), 1);
    const res = await fetchWithTimeout(
      `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=hkHSI,day,${start},${end},1000,qfq`,
      6000,
    );
    if (!res.ok) return [];
    const json = (await res.json()) as {
      data?: { hkHSI?: { day?: string[][]; qfqday?: string[][] } };
    };
    const rows = json.data?.hkHSI?.qfqday ?? json.data?.hkHSI?.day ?? [];
    return rows
      .map((r) => ({ date: r[0] ?? "", close: Number(r[2]) }))
      .filter((pt) => pt.date >= start && Number.isFinite(pt.close) && pt.close > 0);
  } catch {
    return [];
  }
}

async function fetchSinaUsIndexDaily(fromDate: string): Promise<DailyClose[]> {
  try {
    const start = shiftDateStr(fromDate, -14);
    const res = await fetchWithTimeout(
      "https://stock.finance.sina.com.cn/usstock/api/jsonp.php/var/US_MinKService.getDailyK?symbol=.INX",
      9000,
      { Referer: "https://finance.sina.com.cn/" },
    );
    if (!res.ok) return [];
    const text = await res.text();
    const begin = text.indexOf("[");
    const finish = text.lastIndexOf("]");
    if (begin < 0 || finish <= begin) return [];
    const rows = JSON.parse(text.slice(begin, finish + 1)) as { d?: string; c?: string }[];
    if (!Array.isArray(rows)) return [];
    return rows
      .map((r) => ({ date: r.d ?? "", close: Number(r.c) }))
      .filter((pt) => pt.date >= start && Number.isFinite(pt.close) && pt.close > 0);
  } catch {
    return [];
  }
}

async function fetchBenchmarkCloses(
  market: MarketCode,
  fromDate: string,
): Promise<{ points: DailyClose[]; source: string; indexName: string }> {
  const indexName = BENCHMARK_INDEX[market];
  const key = `benchmark|${market}|${fromDate}`;
  const cached = dailyCloseCache.get(key);
  if (cached && Date.now() - cached.at < DAILY_CLOSE_TTL_MS)
    return { points: cached.points, source: cached.source, indexName };
  let points: DailyClose[] = [];
  let source = "";
  if (market === "A") {
    points = await fetchSinaDailyClosesRaw("sh000300", fromDate);
    if (points.length > 0) source = "新浪财经日K";
    if (points.length === 0) {
      points = await fetchYahooDailyClosesRaw("A", "000300.SS", fromDate);
      if (points.length > 0) source = "Yahoo Finance 日线";
    }
  } else if (market === "HK") {
    points = await fetchTencentHkIndexDaily(fromDate);
    if (points.length > 0) source = "腾讯日K";
    if (points.length === 0) {
      points = await fetchYahooDailyClosesRaw("HK", "^HSI", fromDate);
      if (points.length > 0) source = "Yahoo Finance 日线";
    }
  } else {
    points = await fetchSinaUsIndexDaily(fromDate);
    if (points.length > 0) source = "新浪财经日K";
    if (points.length === 0) {
      points = await fetchYahooDailyClosesRaw("US", "^GSPC", fromDate);
      if (points.length > 0) source = "Yahoo Finance 日线";
    }
  }
  points = [...points].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (points.length > 0) dailyCloseCache.set(key, { at: Date.now(), points, source });
  return { points, source, indexName };
}

const hkLotCache = new Map<string, number>();

async function fetchHkLotSize(symbol: string, timeoutMs = 1500): Promise<number | null> {
  const cached = hkLotCache.get(symbol);
  if (cached !== undefined) return cached;
  try {
    const res = await fetchWithTimeout(
      `https://emweb.securities.eastmoney.com/PC_HKF10/CompanyProfile/PageAjax?code=${encodeURIComponent(symbol)}`,
      timeoutMs,
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { zqzl?: { zxjydw?: string } };
    const lot = Number(json.zqzl?.zxjydw);
    if (!Number.isFinite(lot) || lot <= 0) return null;
    hkLotCache.set(symbol, lot);
    return lot;
  } catch {
    return null;
  }
}

interface EnrichedQuote {
  market: MarketCode;
  symbol: string;
  price: number | null;
  changePct: number | null;
  lotSize: number | null;
  source: string;
}

const candidateQuoteCache = new Map<
  string,
  { at: number; price: number; changePct: number | null; source: string }
>();
const CANDIDATE_QUOTE_TTL_MS = 20_000;

/**
 * 候选现价异步补全：新浪批量（4s 封顶——实测请求本身约 1.2s，
 * 旧的 1.5s 封顶会整批误杀）→ 美股缺口走 CNBC 批量 →
 * 其余 Yahoo 并行兜底；港股每手并行取。
 */
async function enrichCandidateQuotes(
  items: { market: MarketCode; symbol: string }[],
): Promise<EnrichedQuote[]> {
  const now = Date.now();
  const missing = items.filter((i) => {
    const c = candidateQuoteCache.get(`${i.market}|${i.symbol}`);
    return !c || now - c.at >= CANDIDATE_QUOTE_TTL_MS;
  });
  const cacheFrom = (map: Map<string, QuoteVal>, source: string) => {
    for (const i of missing) {
      const q = map.get(`${i.market}|${i.symbol}`);
      if (q && q.price !== null) {
        candidateQuoteCache.set(`${i.market}|${i.symbol}`, {
          at: Date.now(),
          price: q.price,
          changePct: q.changePct,
          source,
        });
      }
    }
  };
  const [sina, lots] = await Promise.all([
    fetchSinaQuotes(missing, 4000),
    Promise.all(
      items.map(async (i) =>
        i.market === "HK" ? await fetchHkLotSize(i.symbol) : i.market === "A" ? 100 : 1,
      ),
    ),
  ]);
  cacheFrom(sina, "新浪财经行情");
  let stillMissing = missing.filter((i) => !sina.has(`${i.market}|${i.symbol}`));
  if (stillMissing.some((i) => i.market === "US")) {
    const cnbc = await fetchCnbcQuotes(stillMissing, 3000);
    cacheFrom(cnbc, "CNBC 行情");
    stillMissing = stillMissing.filter((i) => !cnbc.has(`${i.market}|${i.symbol}`));
  }
  if (stillMissing.length > 0) {
    await Promise.all(
      stillMissing.map(async (i) => {
        const y = await fetchYahooQuote(i.market, i.symbol, 2500);
        if (y && y.price !== null) {
          candidateQuoteCache.set(`${i.market}|${i.symbol}`, {
            at: Date.now(),
            price: y.price,
            changePct: y.changePct,
            source: "Yahoo Finance 行情",
          });
        }
      }),
    );
  }
  return items.map((i, idx) => {
    const c = candidateQuoteCache.get(`${i.market}|${i.symbol}`);
    return {
      market: i.market,
      symbol: i.symbol,
      price: c?.price ?? null,
      changePct: c?.changePct ?? null,
      lotSize: lots[idx] ?? null,
      source: c?.source ?? "",
    };
  });
}

interface EmSuggestRow {
  Code?: string;
  Name?: string;
  Classify?: string;
  SecurityTypeName?: string;
  MktNum?: string;
  JYS?: string;
}

function emRowToCandidate(row: EmSuggestRow): SymbolCandidate | null {
  const code = (row.Code ?? "").trim().toUpperCase();
  const name = (row.Name ?? "").trim();
  if (!code || !name) return null;
  const classify = row.Classify ?? "";
  const mkt = row.MktNum ?? "";
  const typeName = row.SecurityTypeName ?? "";
  const base = { symbol: code, name, price: null, changePct: null };
  if (classify === "AStock" && (mkt === "1" || mkt === "0")) {
    return { ...base, market: "A", currency: CURRENCY.A, type: "股票", exchange: typeName || "A股", lotSize: 100 };
  }
  if (classify === "Fund" && (mkt === "1" || mkt === "0")) {
    return {
      ...base,
      market: "A",
      currency: CURRENCY.A,
      type: /ETF/i.test(name) ? "ETF" : "基金",
      exchange: mkt === "1" ? "上交所" : "深交所",
      lotSize: 100,
    };
  }
  if (classify === "NEEQ") {
    return { ...base, market: "A", currency: CURRENCY.A, type: "股票", exchange: "北交所", lotSize: 100 };
  }
  if (classify === "HK") {
    // 10000 以上为窝轮/牛熊证等衍生品，8xxxx 为人民币柜台（本工作台港股按 HKD 记账），都过滤掉
    if (Number(code) >= 10000) return null;
    return {
      ...base,
      symbol: code.padStart(5, "0"),
      market: "HK",
      currency: CURRENCY.HK,
      type: /ETF/i.test(name) ? "ETF" : "股票",
      exchange: "港交所",
      lotSize: null,
    };
  }
  if (classify === "UsStock" && (mkt === "105" || mkt === "106" || mkt === "107")) {
    return {
      ...base,
      market: "US",
      currency: CURRENCY.US,
      type: /ETF/i.test(name) ? "ETF" : "股票",
      exchange: row.JYS ?? "美股",
      lotSize: 1,
    };
  }
  return null;
}

async function searchEastmoney(query: string): Promise<SymbolCandidate[] | null> {
  try {
    const url =
      `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(query)}` +
      `&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=20`;
    const res = await fetchWithTimeout(url, 2000);
    if (!res.ok) return null;
    const json = (await res.json()) as { QuotationCodeTable?: { Data?: EmSuggestRow[] } };
    const rows = json.QuotationCodeTable?.Data ?? [];
    const seen = new Set<string>();
    const out: SymbolCandidate[] = [];
    for (const row of rows) {
      const c = emRowToCandidate(row);
      if (!c) continue;
      const key = `${c.market}|${c.symbol}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
    return out;
  } catch {
    return null;
  }
}

async function searchYahoo(query: string): Promise<SymbolCandidate[] | null> {
  try {
    const res = await fetchWithTimeout(
      `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=10&newsCount=0`,
      1500,
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      quotes?: { symbol?: string; shortname?: string; longname?: string; exchange?: string; quoteType?: string }[];
    };
    const out: SymbolCandidate[] = [];
    for (const q of json.quotes ?? []) {
      if (!q.symbol || (q.quoteType !== "EQUITY" && q.quoteType !== "ETF")) continue;
      const name = q.shortname ?? q.longname ?? q.symbol;
      const type = q.quoteType === "ETF" ? "ETF" : "股票";
      const ex = q.exchange ?? "";
      if (["NMS", "NGM", "NCM", "NYQ", "PCX", "ASE", "BTS"].includes(ex)) {
        out.push({ symbol: q.symbol.toUpperCase(), name, market: "US", currency: CURRENCY.US, type, exchange: ex, price: null, changePct: null, lotSize: 1 });
      } else if (ex === "HKG") {
        out.push({ symbol: q.symbol.replace(/\.HK$/i, "").padStart(5, "0"), name, market: "HK", currency: CURRENCY.HK, type, exchange: "港交所", price: null, changePct: null, lotSize: null });
      } else if (ex === "SHH" || ex === "SHZ") {
        out.push({ symbol: q.symbol.replace(/\.(SS|SZ)$/i, ""), name, market: "A", currency: CURRENCY.A, type, exchange: ex === "SHH" ? "上交所" : "深交所", price: null, changePct: null, lotSize: 100 });
      }
    }
    return out;
  } catch {
    return null;
  }
}

/** 腾讯财经 smartbox 联想：中文名/拼音/代码均可，三市场，实测约 0.8–1.3s。
    格式 v_hint="hk~00700~腾讯控股~txkg~GP^us~voo.am~标普500etfvanguard~...~GP"，
    名称中的中文以 \uXXXX 字面量返回，拉丁字母全小写需规整。 */
async function searchTencent(query: string): Promise<SymbolCandidate[] | null> {
  try {
    const res = await fetchWithTimeout(
      `https://smartbox.gtimg.cn/s3/?q=${encodeURIComponent(query)}&t=all`,
      1800,
    );
    if (!res.ok) return null;
    const text = await res.text();
    const m = text.match(/v_hint="([^"]*)"/);
    if (!m || m[1] === undefined) return null;
    if (m[1] === "N" || m[1] === "") return [];
    const out: SymbolCandidate[] = [];
    const seen = new Set<string>();
    for (const row of m[1].split("^")) {
      const parts = row.split("~");
      if (parts.length < 5) continue;
      const [prefix = "", codeRaw = "", nameRaw = "", , typeRaw = ""] = parts;
      if (!typeRaw.startsWith("GP") && typeRaw !== "ETF") continue;
      let name = nameRaw
        .replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
        .replace(/etf/gi, "ETF")
        .replace(/vanguard/gi, "Vanguard")
        .replace(/invesco/gi, "Invesco")
        .replace(/ishares/gi, "iShares")
        .replace(/schwab/gi, "Schwab")
        .replace(/spdr/gi, "SPDR")
        .trim();
      if (!name) continue;
      const base = { name, price: null, changePct: null };
      let c: SymbolCandidate | null = null;
      if (prefix === "sh" || prefix === "sz" || prefix === "bj") {
        c = {
          ...base,
          symbol: codeRaw.toUpperCase(),
          market: "A",
          currency: CURRENCY.A,
          type: typeRaw === "ETF" || /ETF/i.test(name) ? "ETF" : "股票",
          exchange: prefix === "sh" ? "上交所" : prefix === "sz" ? "深交所" : "北交所",
          lotSize: 100,
        };
      } else if (prefix === "hk") {
        // 10000 以上为窝轮/牛熊证，8xxxx 为人民币柜台（本工作台按 HKD 记账），过滤
        if (!/^\d+$/.test(codeRaw) || Number(codeRaw) >= 10000) continue;
        name = /sw$/i.test(name) ? name.replace(/sw$/i, "-SW") : name.replace(/w$/i, "-W");
        c = {
          ...base,
          name,
          symbol: codeRaw.padStart(5, "0"),
          market: "HK",
          currency: CURRENCY.HK,
          type: typeRaw === "ETF" || /ETF/i.test(name) ? "ETF" : "股票",
          exchange: "港交所",
          lotSize: null,
        };
      } else if (prefix === "us") {
        const [sym = "", suffix = ""] = codeRaw.split(".");
        if (!/^[a-z][a-z0-9-]*$/i.test(sym)) continue;
        if (suffix === "ps") continue; // 粉单 OTC，不纳入
        c = {
          ...base,
          symbol: sym.toUpperCase(),
          market: "US",
          currency: CURRENCY.US,
          type: /ETF/i.test(name) ? "ETF" : "股票",
          exchange: suffix === "oq" ? "纳斯达克" : suffix === "n" ? "纽交所" : suffix === "am" ? "美交所" : "美股",
          lotSize: 1,
        };
      }
      if (!c) continue;
      const key = `${c.market}|${c.symbol}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
    return out;
  } catch {
    return null;
  }
}

interface SearchOutcome {
  status: "ok" | "empty" | "error";
  source: string;
  candidates: SymbolCandidate[];
}

const searchCache = new Map<string, { at: number; result: SearchOutcome }>();
const SEARCH_CACHE_TTL_MS = 15 * 60_000;
const SEARCH_DEADLINE_MS = 2000;
const SEARCH_GRACE_MS = 400;

interface SourceResult {
  name: string;
  priority: number;
  candidates: SymbolCandidate[] | null;
}

function mergeCandidates(query: string, arrived: SourceResult[]): SearchOutcome {
  const nonEmpty = arrived
    .filter((a) => a.candidates !== null && a.candidates.length > 0)
    .sort((a, b) => a.priority - b.priority);
  if (nonEmpty.length === 0) {
    const allFailed = arrived.length > 0 && arrived.every((a) => a.candidates === null);
    return { status: allFailed ? "error" : "empty", source: "", candidates: [] };
  }
  const byKey = new Map<string, SymbolCandidate>();
  for (const src of nonEmpty) {
    for (const c of src.candidates ?? []) {
      const key = `${c.market}|${c.symbol}`;
      const existing = byKey.get(key);
      if (!existing) byKey.set(key, { ...c });
      else {
        if (existing.lotSize === null && c.lotSize !== null) existing.lotSize = c.lotSize;
        // 中文名优先：Yahoo 常给截断英文名（如 563360），腾讯/东财中文名覆盖之
        const hasCjk = (v: string) => /[\u4e00-\u9fff]/.test(v);
        if (!hasCjk(existing.name) && hasCjk(c.name)) {
          existing.name = c.name;
          existing.type = c.type;
        }
      }
    }
  }
  const q = query.trim().toUpperCase();
  const rank = (c: SymbolCandidate) =>
    c.symbol === q || c.symbol.replace(/^0+/, "") === q.replace(/^0+/, "") ? 0 : 1;
  const candidates = [...byKey.values()]
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, 10);
  return {
    status: "ok",
    source: nonEmpty.map((a) => a.name).join(" · "),
    candidates,
  };
}

/** 三源并行竞速：首个非空结果到达后，若更高优先级源还在途，最多再等
    400ms 合并；总时长 2 秒封顶。不等现价补全，候选先行。 */
async function searchSymbols(queryRaw: string): Promise<SearchOutcome> {
  const query = queryRaw.trim();
  const cacheKey = query.toLowerCase();
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL_MS) return cached.result;

  const sources: { name: string; priority: number; run: () => Promise<SymbolCandidate[] | null> }[] = [
    { name: "腾讯财经搜索", priority: 0, run: () => searchTencent(query) },
    { name: "东方财富搜索", priority: 1, run: () => searchEastmoney(query) },
    { name: "Yahoo Finance 搜索", priority: 2, run: () => searchYahoo(query) },
  ];
  const arrived: SourceResult[] = [];
  let notify: (() => void) | null = null;
  const promises = sources.map((s) =>
    s
      .run()
      .catch(() => null)
      .then((candidates) => {
        const r: SourceResult = { name: s.name, priority: s.priority, candidates };
        arrived.push(r);
        notify?.();
        return r;
      }),
  );
  // 迟到源的结果并入缓存，下次同关键词直接秒回更全的候选
  void Promise.all(promises).then((all) => {
    const merged = mergeCandidates(query, all);
    if (merged.status === "ok") {
      searchCache.set(cacheKey, { at: Date.now(), result: merged });
    }
  });

  const deadline = Date.now() + SEARCH_DEADLINE_MS;
  let firstNonEmptyAt: number | null = null;
  for (;;) {
    const nonEmpty = arrived.filter((a) => a.candidates !== null && a.candidates.length > 0);
    if (nonEmpty.length > 0) {
      if (firstNonEmptyAt === null) firstNonEmptyAt = Date.now();
      const bestPriority = Math.min(...nonEmpty.map((a) => a.priority));
      const higherPending = sources.some(
        (s) => s.priority < bestPriority && !arrived.some((a) => a.priority === s.priority),
      );
      if (!higherPending) break;
      const exactCode = /^\d{5,6}$/.test(query.trim());
      const nameNeedsChinese =
        exactCode &&
        nonEmpty.every((a) =>
          (a.candidates ?? []).every((c) => !/[\u4e00-\u9fff]/.test(c.name)),
        );
      if (!nameNeedsChinese && Date.now() - firstNonEmptyAt >= SEARCH_GRACE_MS) break;
    }
    if (arrived.length >= sources.length) break;
    const remain = deadline - Date.now();
    if (remain <= 0) break;
    const waitMs =
      firstNonEmptyAt !== null
        ? Math.min(remain, SEARCH_GRACE_MS - (Date.now() - firstNonEmptyAt))
        : remain;
    if (waitMs <= 0) break;
    await new Promise<void>((resolve) => {
      notify = resolve;
      setTimeout(resolve, waitMs);
    });
    notify = null;
  }

  const result = mergeCandidates(query, arrived);
  if (result.status === "ok") {
    searchCache.set(cacheKey, { at: Date.now(), result });
  }
  return result;
}
