import { describe, expect, it } from "vitest";
import { mcpUiCredits } from "../i18n/locales/modules/mcpUiCredits.js";
import { buildEnvCreditsHtml } from "../resources/env-credits.js";
import {
  buildCreditsSpark,
  buildEnvCreditsPayload,
  buildReceiptDailyTotals,
  buildEnvMetricsPayload,
  CREDITS_MODULE_KEYS,
  downsampleMetricIndices,
  formatCurveTime,
  isBillingExpired,
  mapCreditsModules,
  METRICS_SPARK_MAX_POINTS,
  moduleKeyOf,
  resolveCreditsBranch,
  resolveIsolatedDaysLeft,
  resolvePlanCode,
  sumCreditsValue,
  sumDeductValue,
  summarizeUsageDetail,
  trimUsageForReceipt,
  RECEIPT_DAILY_DAYS,
  pickCreditsBilling,
  PLAN_CREDITS_TOTAL,
  type CreditsUsageLike,
} from "./env-credits-payload.js";

const SCF: CreditsUsageLike = {
  Module: "SCF",
  CreditsValue: 12,
  DeductValue: 12,
  MetricUsageDetail: [
    {
      ValueDetailList: [
        { CalcTime: "2026-08-01", CreditsValue: 2 },
        { CalcTime: "2026-08-02", CreditsValue: 4 },
        { CalcTime: "2026-08-03", CreditsValue: 6 },
      ],
    },
  ],
};
const COS: CreditsUsageLike = {
  Module: "COS",
  CreditsValue: 30,
  DeductValue: 30,
  MetricUsageDetail: [
    {
      ValueDetailList: [
        { CalcTime: "2026-08-02", CreditsValue: 5 },
        { CalcTime: "2026-08-03", CreditsValue: 25 },
      ],
    },
  ],
};

describe("resolvePlanCode", () => {
  it("体验族（free / activity / trial / 中文）归到 trial", () => {
    expect(resolvePlanCode("baas_free").plan).toBe("trial");
    expect(resolvePlanCode("baas_activity").plan).toBe("trial");
    expect(resolvePlanCode("trial").plan).toBe("trial");
    expect(resolvePlanCode("免费体验版").plan).toBe("trial");
  });

  it("付费族要求与前缀剥离后的枚举完全相等，不做模糊包含匹配", () => {
    expect(resolvePlanCode("baas_personal").plan).toBe("personal");
    expect(resolvePlanCode("baas_pf_standard").plan).toBe("standard");
    expect(resolvePlanCode("baas_enterprise").plan).toBe("enterprise");
    expect(resolvePlanCode("baas_pf_enterprise_advanced").plan).toBe("enterpriseAdvanced");
  });

  it("认不出时 plan 为空、plan_raw 原样保留（不猜）", () => {
    expect(resolvePlanCode("baas_ultra")).toEqual({
      plan: null,
      plan_raw: "baas_ultra",
    });
    expect(resolvePlanCode("pkg-id-a")).toEqual({ plan: null, plan_raw: "pkg-id-a" });
    expect(resolvePlanCode(null)).toEqual({ plan: null, plan_raw: null });
    expect(resolvePlanCode("  ")).toEqual({ plan: null, plan_raw: null });
  });
});

describe("resolveCreditsBranch（四分支 + 信息不足）", () => {
  it("体验版达上限 → trialExhausted", () => {
    expect(
      resolveCreditsBranch({ plan: "trial", used: 3000, total: 3000, balance: 100 }),
    ).toBe("trialExhausted");
    expect(
      resolveCreditsBranch({ plan: "trial", used: 3100, total: 3000, balance: null }),
    ).toBe("trialExhausted");
  });

  it("付费版达上限 → stopped", () => {
    expect(
      resolveCreditsBranch({ plan: "standard", used: 5000, total: 5000, balance: 10 }),
    ).toBe("stopped");
    expect(
      resolveCreditsBranch({ plan: "enterpriseAdvanced", used: 9, total: 9, balance: null }),
    ).toBe("stopped");
  });

  it("套餐过期 → expired（优先于其它分支）", () => {
    expect(
      resolveCreditsBranch({ plan: "trial", used: 3000, total: 3000, expired: true }),
    ).toBe("expired");
    expect(
      resolveCreditsBranch({ plan: "personal", used: 1, total: null, expired: true }),
    ).toBe("expired");
  });

  it("余额为负且资源点未耗尽 → arrears", () => {
    expect(
      resolveCreditsBranch({ plan: "personal", used: 10, total: null, balance: -0.5 }),
    ).toBe("arrears");
  });

  it("确认无告警 → normal（边界：total-1 是 normal、total 是耗尽）", () => {
    expect(
      resolveCreditsBranch({ plan: "personal", used: 39999, total: 40000, expired: false }),
    ).toBe("normal");
    expect(
      resolveCreditsBranch({
        plan: "personal",
        used: 40000,
        total: 40000,
        expired: false,
        balance: 0,
      }),
    ).toBe("stopped");
    expect(
      resolveCreditsBranch({ plan: "trial", used: 2999, total: 3000, expired: false }),
    ).toBe("normal");
    // 余额未知或非负都算"无告警"
    expect(
      resolveCreditsBranch({ plan: "trial", used: 0, total: 3000, expired: false, balance: null }),
    ).toBe("normal");
    expect(
      resolveCreditsBranch({ plan: "standard", used: 1, total: 330000, expired: false, balance: 12.5 }),
    ).toBe("normal");
  });

  it("信息不足 → unknown（不猜）：total 未知、套餐码认不出、到期未知都不给 normal", () => {
    // 没有 total 就判断不了"耗尽"，也确认不了"够用"
    expect(resolveCreditsBranch({ plan: "standard", used: 9999, total: null })).toBe("unknown");
    // 套餐码认不出
    expect(resolveCreditsBranch({ plan: null, used: 10, total: 10 })).toBe("unknown");
    // 什么都没有
    expect(resolveCreditsBranch({ plan: null })).toBe("unknown");
    // 用量没到顶但**到期未知**（expired 字段缺失）⇒ 不能确认无告警
    expect(resolveCreditsBranch({ plan: "trial", used: 1, total: 3000, balance: 5 })).toBe(
      "unknown",
    );
    expect(
      resolveCreditsBranch({ plan: "trial", used: 1, total: 3000, expired: undefined }),
    ).toBe("unknown");
  });

  it("欠费优先于 normal：余额为负且未耗尽 → arrears", () => {
    expect(
      resolveCreditsBranch({ plan: "trial", used: 1, total: 3000, expired: false, balance: -3 }),
    ).toBe("arrears");
  });

  it("体验版耗尽但余额为负 → unknown：trialExhausted 的话术断言「账户余额充足」，此时不成立", () => {
    expect(
      resolveCreditsBranch({ plan: "trial", used: 3000, total: 3000, balance: -1 }),
    ).toBe("unknown");
  });
});

describe("用量换算", () => {
  it("used 是 Usages[].CreditsValue 求和；列表为空是 0，拿不到是 null", () => {
    expect(sumCreditsValue([SCF, COS])).toBe(42);
    expect(sumCreditsValue([])).toBe(0);
    expect(sumCreditsValue(null)).toBeNull();
    expect(sumCreditsValue(undefined)).toBeNull();
  });

  it("模块码一律映射成规范键，认不出的落 other，绝不透传原始码", () => {
    expect(mapCreditsModules([SCF, COS, { Module: "HOSTING", CreditsValue: 3 }])).toEqual([
      { module: "functions", credits_value: 12 },
      { module: "storage", credits_value: 30 },
      { module: "hosting", credits_value: 3 },
    ]);
    // 认不出的码（含大小写/空白差异）也落 other，不原样出现
    expect(moduleKeyOf("ZZZ-UNKNOWN")).toBe("other");
    expect(moduleKeyOf("  ")).toBe("other");
    expect(mapCreditsModules([{ Module: "ZZZ-UNKNOWN", CreditsValue: 1 }])).toEqual([
      { module: "other", credits_value: 1 },
    ]);
    expect(mapCreditsModules([])).toBeUndefined();
    expect(mapCreditsModules(null)).toBeUndefined();
  });

  it("点数为 0 的模块不占一行：20 个模块里大部分是 0 时，卡片只画花钱的那几个", () => {
    // 实测环境 ai-eval 就是这样：只有存储真的扣了点数，其余模块全是 0。
    // 全画出来是一排「数据库 0 · 云函数 0 · AI 0 …」，把真正花钱的挤成噪声。
    expect(
      mapCreditsModules([
        { Module: "COS", CreditsValue: 7.44 },
        { Module: "HOSTING", CreditsValue: 0.6 },
        { Module: "Gateway", CreditsValue: 0.04 }, // 半点以下：卡片上没有小数位，印出来就是「环境调用 0」
        { Module: "FLEXDB", CreditsValue: 0 },
        { Module: "SCF", CreditsValue: 0 },
        { Module: "AI", CreditsValue: 0 },
      ]),
    ).toEqual([
      { module: "storage", credits_value: 7.44 },
      { module: "hosting", credits_value: 0.6 },
    ]);
    // 一个非零模块都没有 ⇒ 不传模块列表，而不是传一串 0
    expect(mapCreditsModules([{ Module: "FLEXDB", CreditsValue: 0 }])).toBeUndefined();
    // 全都不到半点时不能滤成空白：宁可按原样显示零点几
    expect(
      mapCreditsModules([
        { Module: "FLEXDB", CreditsValue: 0.1 },
        { Module: "COS", CreditsValue: 0.2 },
      ]),
    ).toEqual([
      { module: "database", credits_value: 0.1 },
      { module: "storage", credits_value: 0.2 },
    ]);
  });

  // 镜像 ENV_USAGE_MODULE_VALUES（env.ts）的全部 20 个码
  const codes = [
    "FLEXDB",
    "TDSQL",
    "PostgreSQL",
    "SCF",
    "CBF",
    "EKS",
    "COS",
    "AI",
    "Token",
    "HOSTING",
    "Auth",
    "Gateway",
    "Workflow",
    "CLS",
    "EO",
    "STORAGE_EO",
    "CI",
    "VM",
    "StableIP",
    "Other",
  ];

  // 旧码：`Gateway` 的拆分子类，已不在清单里（同传会重复计费），
  // 但映射表保留一份，免得历史响应带回旧码时落到 `other`。
  const legacyCodes = ["APIInvocation", "HTTPInvocation"];

  it("规范键集合固定 10 个，且覆盖每个已知模块码", () => {
    expect([...CREDITS_MODULE_KEYS]).toEqual([
      "functions",
      "database",
      "storage",
      "ai",
      "auth",
      "api",
      "http",
      "hosting",
      "workflow",
      "other",
    ]);
    // 每个成员都必须真的有码能映射过来（不留永不产出的死键，例如曾经留过的 cdn）
    const reachable = new Set([...codes, ...legacyCodes].map((code) => moduleKeyOf(code)));
    for (const key of CREDITS_MODULE_KEYS) {
      expect(reachable, `${key} 应有模块码映射到它`).toContain(key);
    }
    for (const code of [...codes, ...legacyCodes]) {
      const key = moduleKeyOf(code);
      expect(CREDITS_MODULE_KEYS, `${code} 应落在规范键集合内`).toContain(key);
      // 规范键一律小写，且不等于云 API 的原始码（原码都是大写/驼峰形式）
      expect(key).toBe(key.toLowerCase());
      expect(key).not.toBe(code);
    }
    // 只有含义明确的才给具体键
    expect(moduleKeyOf("FLEXDB")).toBe("database");
    expect(moduleKeyOf("TDSQL")).toBe("database");
    // PostgreSQL 是自己的模块码，不能因为「TDSQL 已经落 database」就漏掉它（漏掉 = PG 环境用量显示 0）
    expect(moduleKeyOf("PostgreSQL")).toBe("database");
    expect(moduleKeyOf("SCF")).toBe("functions");
    // CBF 是 CBF 后端环境的云函数，与 SCF 同类
    expect(moduleKeyOf("CBF")).toBe("functions");
    expect(moduleKeyOf("COS")).toBe("storage");
    // 数据万象、边缘存储都归存储
    expect(moduleKeyOf("CI")).toBe("storage");
    expect(moduleKeyOf("STORAGE_EO")).toBe("storage");
    expect(moduleKeyOf("AI")).toBe("ai");
    // Token 模块的指标是 InputToken./OutputToken.<model>（单位 tokens）→ 同属大模型消耗
    expect(moduleKeyOf("Token")).toBe("ai");
    expect(moduleKeyOf("Auth")).toBe("auth");
    // 环境调用（含 API 调用与 HTTP 网关）现在只有 Gateway 一个码
    expect(moduleKeyOf("Gateway")).toBe("api");
    // 有官方依据的三项
    expect(moduleKeyOf("HTTPInvocation")).toBe("http");
    expect(moduleKeyOf("HOSTING")).toBe("hosting");
    expect(moduleKeyOf("Workflow")).toBe("workflow");
    // 没有把握的一律落 other（宁可少说，不编不准的名字）
    expect(moduleKeyOf("EKS")).toBe("other");
    expect(moduleKeyOf("CLS")).toBe("other");
    expect(moduleKeyOf("EO")).toBe("other");
    expect(moduleKeyOf("VM")).toBe("other");
    expect(moduleKeyOf("Other")).toBe("other");
  });

  it("同一规范键的多条聚合为一行（多个码落 other 时尤其重要）", () => {
    // FLEXDB 与 TDSQL 都落 database → 一行、值累加
    expect(
      mapCreditsModules([
        { Module: "FLEXDB", CreditsValue: 2 },
        { Module: "TDSQL", CreditsValue: 3 },
      ]),
    ).toEqual([{ module: "database", credits_value: 5 }]);

    // EKS / VM / 未知码都落 other → 只出一行「其它」，不出现重复行
    expect(
      mapCreditsModules([
        { Module: "SCF", CreditsValue: 12 },
        { Module: "EKS", CreditsValue: 5 },
        { Module: "VM", CreditsValue: 7 },
        { Module: "ZZZ-UNKNOWN", CreditsValue: 1 },
      ]),
    ).toEqual([
      { module: "functions", credits_value: 12 },
      { module: "other", credits_value: 13 },
    ]);

    // 行的顺序 = 各规范键首次出现的顺序
    const rowOrder = mapCreditsModules([
      { Module: "HOSTING", CreditsValue: 1 },
      { Module: "SCF", CreditsValue: 2 },
      { Module: "Workflow", CreditsValue: 3 },
    ]) ?? [];
    expect(rowOrder.map((row) => row.module)).toEqual(["hosting", "functions", "workflow"]);
  });

  it("规范集里的每个键在词典与客户端标签表里都有标签（否则该行会静默消失）", () => {
    const zh = mcpUiCredits.zh as Record<string, string>;
    const en = mcpUiCredits.en as Record<string, string>;
    const panelHtml = buildEnvCreditsHtml("en", {
      envId: null,
      site: "domestic",
      region: "ap-shanghai",
    });

    for (const key of CREDITS_MODULE_KEYS) {
      // 词典（中英各一份，非空）
      expect(zh[`module.${key}`], `zh 缺 module.${key}`).toBeTruthy();
      expect(en[`module.${key}`], `en 缺 module.${key}`).toBeTruthy();
      // 客户端 T.module 真的把这一键接进了面板（否则客户端兜底是空串，整行不显示）。
      // 生成的是脚本里的 JS 对象字面量，所以是真实的双引号，不是 HTML 转义后的实体。
      expect(panelHtml, `客户端 T.module 缺 ${key}`).toContain(`${key}: "`);
    }
  });

  it("缺 CreditsValue 的条目在求和与分模块处跳过、不当 0（曲线不受它影响，见下一条）", () => {
    const valueless: CreditsUsageLike = {
      Module: "COS",
      MetricUsageDetail: [{ ValueDetailList: [{ CalcTime: "2026-08-09", CreditsValue: 7 }] }],
    };
    // 求和：跳过缺值条目，不退化成"把它当 0"
    expect(sumCreditsValue([SCF, valueless])).toBe(12);
    // 全缺 ⇒ 不可用，不是 0
    expect(sumCreditsValue([{ Module: "SCF" }, valueless])).toBeNull();
    expect(sumCreditsValue([{ Module: "SCF", CreditsValue: Number.NaN }])).toBeNull();
    expect(sumCreditsValue([{ Module: "SCF", CreditsValue: Number.POSITIVE_INFINITY }])).toBeNull();
    // 空列表仍是 0：查询成功、本周期确实没用量（与"拿不到"严格区分）
    expect(sumCreditsValue([])).toBe(0);
    // 分模块同样跳过该条目（不出现 credits_value: 0）
    expect(mapCreditsModules([SCF, valueless])).toEqual([{ module: "functions", credits_value: 12 }]);
    // 但**曲线不受条目级聚合值影响**：逐日明细是真数据，照样画
    expect(buildCreditsSpark([SCF, valueless])).toEqual([
      { calc_time: "2026-08-01", credits_value: 2 },
      { calc_time: "2026-08-02", credits_value: 4 },
      { calc_time: "2026-08-03", credits_value: 6 },
      { calc_time: "2026-08-09", credits_value: 7 },
    ]);
  });

  it("套餐内用量求和：任一条目缺 DeductValue 就整体不可用（不拿部分和凑）", () => {
    expect(sumDeductValue([])).toBe(0);
    expect(sumDeductValue([SCF, COS])).toBe(42);
    expect(sumDeductValue(null)).toBeNull();
    expect(sumDeductValue(undefined)).toBeNull();
    expect(sumDeductValue([{ Module: "SCF" }])).toBeNull();
    // 一条有、一条没有 ⇒ 不返回 12 这种部分和
    expect(sumDeductValue([SCF, { Module: "COS", CreditsValue: 30 }])).toBeNull();
  });

  it("spark 按 CalcTime 汇总并只留最近 7 个点", () => {
    expect(buildCreditsSpark([SCF, COS])).toEqual([
      { calc_time: "2026-08-01", credits_value: 2 },
      { calc_time: "2026-08-02", credits_value: 9 },
      { calc_time: "2026-08-03", credits_value: 31 },
    ]);

    const many: CreditsUsageLike[] = [
      {
        Module: "SCF",
        CreditsValue: 55,
        MetricUsageDetail: [
          {
            ValueDetailList: Array.from({ length: 10 }, (_, index) => ({
              CalcTime: `2026-08-${String(index + 1).padStart(2, "0")}`,
              CreditsValue: index + 1,
            })),
          },
        ],
      },
    ];
    const points = buildCreditsSpark(many);
    expect(points).toHaveLength(7);
    expect(points?.[0]?.calc_time).toBe("2026-08-04");
    expect(points?.[6]?.calc_time).toBe("2026-08-10");

    expect(buildCreditsSpark([])).toBeUndefined();
    expect(buildCreditsSpark([{ Module: "SCF", MetricUsageDetail: [] }])).toBeUndefined();
  });
});

describe("计费时间推导", () => {
  const now = new Date("2026-09-06T00:00:00");

  it("进入隔离期即视为过期；否则看到期时间", () => {
    expect(isBillingExpired({ IsolatedTime: "2026-09-01 00:00:00" }, now)).toBe(true);
    expect(isBillingExpired({ ExpireTime: "2026-09-01 00:00:00" }, now)).toBe(true);
    expect(isBillingExpired({ ExpireTime: "2026-10-01 00:00:00" }, now)).toBe(false);
    expect(isBillingExpired({}, now)).toBeUndefined();
    expect(isBillingExpired({ ExpireTime: "not-a-time" }, now)).toBeUndefined();
    expect(isBillingExpired(null, now)).toBeUndefined();
  });

  it("隔离期剩余天数按 15 天窗口算，并在 0..15 内夹紧", () => {
    expect(resolveIsolatedDaysLeft({ IsolatedTime: "2026-09-01 00:00:00" }, now)).toBe(10);
    expect(resolveIsolatedDaysLeft({ IsolatedTime: "2026-09-05 00:00:00" }, now)).toBe(14);
    expect(resolveIsolatedDaysLeft({ IsolatedTime: "2026-08-01 00:00:00" }, now)).toBe(0);
    expect(resolveIsolatedDaysLeft({ ExpireTime: "2026-09-01 00:00:00" }, now)).toBeNull();
    expect(resolveIsolatedDaysLeft(null, now)).toBeNull();
  });
});

describe("PLAN_CREDITS_TOTAL（官方文档配额表：876/127357）", () => {
  it("五种套餐都有配额，且与文档一致（体验版 3000 / 个人版 40000 / 标准版 330000 / 企业版 1500000 / 企业高级版 6500000）", () => {
    expect(PLAN_CREDITS_TOTAL).toEqual({
      trial: 3000,
      personal: 40000,
      standard: 330000,
      enterprise: 1500000,
      enterpriseAdvanced: 6500000,
    });
  });
});

describe("按 type 过滤过的查询：used 是子集，不能配全量 total", () => {
  const base = {
    envId: "env-filtered",
    planRaw: "baas_free",
    usages: [SCF],
    site: "domestic",
    region: "ap-shanghai",
    expired: false,
  };

  it("过滤时只给 used、不给 total，结论压成 unknown；modules / spark 照实给", () => {
    const payload = buildEnvCreditsPayload({ ...base, modulesFiltered: true });

    expect(payload.branch).toBe("unknown");
    // `unknown` 的成因要能和"读不到数据"区分开（面板话术按它选）
    expect(payload.scope).toBe("filtered");
    expect(payload.credits).toEqual({ used: 12 });
    expect(payload.credits).not.toHaveProperty("total");
    // 过滤后的子集照实展示（它们本来就是被选模块的数据）
    expect(payload.modules).toEqual([{ module: "functions", credits_value: 12 }]);
    expect(payload.spark).toHaveLength(3);
    // 套餐本身仍然照实给（与过滤无关）
    expect(payload.plan).toBe("trial");
  });

  it("对照组：同一条数据不过滤时给 total 与真实结论", () => {
    const payload = buildEnvCreditsPayload({ ...base });

    expect(payload.credits).toEqual({ total: PLAN_CREDITS_TOTAL.trial, used: 12, source: "detail" });
    expect(payload.branch).toBe("normal");
    expect(payload.scope).toBe("full");
  });

  it("过滤 + 用量拿不到 ⇒ 连 credits 都不传（不留一个只有 used 的空壳）", () => {
    const payload = buildEnvCreditsPayload({
      ...base,
      usages: [{ Module: "SCF" }],
      modulesFiltered: true,
    });

    expect(payload).not.toHaveProperty("credits");
    expect(payload.branch).toBe("unknown");
    expect(payload).not.toHaveProperty("modules");
  });
});

describe("求和不完整（部分和）保护：不配全量配额、不下结论", () => {
  const detailWithoutAggregate: CreditsUsageLike = {
    Module: "COS",
    MetricUsageDetail: [{ ValueDetailList: [{ CalcTime: "2026-08-09", CreditsValue: 7 }] }],
  };

  it("有条目缺聚合值 ⇒ 曲线照画、省掉 total、结论压成 unknown", () => {
    const payload = buildEnvCreditsPayload({
      envId: "env-partial",
      planRaw: "baas_free",
      usages: [SCF, detailWithoutAggregate],
      site: "domestic",
      region: "ap-shanghai",
      expired: false,
    });

    expect(payload.branch).toBe("unknown");
    // 与 filtered 分开：这里是"求和本身不完整"，不是"调用方只选了部分模块"
    expect(payload.scope).toBe("partial");
    // 部分和照给（面板 pct === null 时不画进度条），但不配全量配额
    expect(payload.credits).toEqual({ used: 12 });
    expect(payload.credits).not.toHaveProperty("total");
    // 曲线不因条目级聚合值缺失而消失（逐日明细是真数据）
    expect(payload.spark).toEqual([
      { calc_time: "2026-08-01", credits_value: 2 },
      { calc_time: "2026-08-02", credits_value: 4 },
      { calc_time: "2026-08-03", credits_value: 6 },
      { calc_time: "2026-08-09", credits_value: 7 },
    ]);
    // 分模块只出有聚合值的那一项（缺值的条目不当 0）
    expect(payload.modules).toEqual([{ module: "functions", credits_value: 12 }]);
  });

  it("对照：每个条目都有聚合值且未过滤 ⇒ 照常出 total 与结论（保护不过度触发）", () => {
    const payload = buildEnvCreditsPayload({
      envId: "env-complete",
      planRaw: "baas_free",
      usages: [SCF, COS],
      site: "domestic",
      region: "ap-shanghai",
      expired: false,
    });

    expect(payload.credits).toEqual({ total: PLAN_CREDITS_TOTAL.trial, used: 42, source: "detail" });
    expect(payload.branch).toBe("normal");
  });
});

describe("buildEnvCreditsPayload", () => {
  it("体验版：credits 带上 total（3000）与 used，模块与 spark 一并给出", () => {
    const payload = buildEnvCreditsPayload({
      envId: "env-trial",
      envAlias: "我的体验环境",
      planRaw: "baas_free",
      usages: [SCF, COS],
      site: "domestic",
      region: "ap-shanghai",
      expired: false,
    });

    expect(payload).toMatchObject({
      branch: "normal",
      env_alias: "我的体验环境",
      env_id: "env-trial",
      plan: "trial",
      plan_raw: "baas_free",
      site: "domestic",
      current_region: "ap-shanghai",
      credits: { total: PLAN_CREDITS_TOTAL.trial, used: 42 },
      balance: null,
    });
    expect(payload.modules).toHaveLength(2);
    expect(payload.spark).toHaveLength(3);
    expect(payload.isolated_days_left).toBeUndefined();
  });

  it("分子取套餐内用量 DeductValue（不是总消耗 CreditsValue）：控制台 79% 不能被读成 88%", () => {
    // 2026-11-04 线上报告的形状：PG 环境分模块总消耗 3.5 万点，套餐内只扣了 3.1 万点，
    // 差额是被按量计费 / 免费额度吃掉的部分。拿总消耗除 40000 配额会把用量算多。
    const payload = buildEnvCreditsPayload({
      envId: "env-pg",
      planRaw: "baas_personal",
      usages: [
        { Module: "PostgreSQL", CreditsValue: 16900, DeductValue: 15000 },
        { Module: "SCF", CreditsValue: 59, DeductValue: 59 },
        { Module: "Other", CreditsValue: 17540, DeductValue: 15000 },
      ],
      site: "domestic",
      region: "ap-shanghai",
      expired: false,
    });

    expect(payload.credits).toEqual({ total: PLAN_CREDITS_TOTAL.personal, used: 30059, source: "detail" });
    // 分模块行仍是该模块的总消耗（与控制台「功能用量概览」同口径）→ 行之和不必等于 used
    expect(payload.modules).toEqual([
      { module: "database", credits_value: 16900 },
      { module: "functions", credits_value: 59 },
      { module: "other", credits_value: 17540 },
    ]);
  });

  it("读不到套餐口径（没有 DeductValue）⇒ 退回总消耗展示，但不与配额相除", () => {
    const payload = buildEnvCreditsPayload({
      envId: "env-legacy",
      planRaw: "baas_personal",
      usages: [{ Module: "SCF", CreditsValue: 12 }],
      site: "domestic",
      region: "ap-shanghai",
      expired: false,
    });

    expect(payload.credits).toEqual({ used: 12 });
    expect(payload.credits).not.toHaveProperty("total");
    expect(payload.branch).toBe("unknown");
  });

  it("付费套餐的 total 来自配额表（个人版 40000）；套餐码认不出才不传 credits", () => {
    const payload = buildEnvCreditsPayload({
      envId: "env-paid",
      planRaw: "baas_personal",
      usages: [SCF],
      site: "domestic",
      region: "ap-guangzhou",
      expired: false,
      balance: null,
    });

    expect(payload.plan).toBe("personal");
    expect(payload.credits).toEqual({ total: PLAN_CREDITS_TOTAL.personal, used: 12, source: "detail" });
    expect(payload.branch).toBe("normal");
    expect(payload.modules).toEqual([{ module: "functions", credits_value: 12 }]);

    // 认不出的套餐码不拿任何默认配额兜底：不传 total（也不猜结论），但真实拿到的
    // used 照给——面板支持"只有 used、没有 total"的形态（pct === null 时不画进度条）
    const unknownPlan = buildEnvCreditsPayload({
      envId: "env-unknown-plan",
      planRaw: "baas_ultra",
      usages: [SCF],
      site: "domestic",
      region: "ap-guangzhou",
      expired: false,
    });
    expect(unknownPlan.plan).toBeNull();
    expect(unknownPlan.plan_raw).toBe("baas_ultra");
    expect(unknownPlan.credits).toEqual({ used: 12, source: "detail" });
    expect(unknownPlan.credits).not.toHaveProperty("total");
    expect(unknownPlan.branch).toBe("unknown");
  });

  it("到期分支：带上隔离期剩余天数；非到期不给该字段", () => {
    const now = new Date("2026-09-06T00:00:00");
    const billing = { IsolatedTime: "2026-09-01 00:00:00" };
    const expiredPayload = buildEnvCreditsPayload({
      envId: "env-expired",
      planRaw: "baas_standard",
      usages: [],
      site: "domestic",
      region: "ap-shanghai",
      expired: isBillingExpired(billing, now),
      isolatedDaysLeft: resolveIsolatedDaysLeft(billing, now),
    });
    expect(expiredPayload.branch).toBe("expired");
    expect(expiredPayload.isolated_days_left).toBe(10);

    const healthyPayload = buildEnvCreditsPayload({
      envId: "env-ok",
      planRaw: "baas_standard",
      usages: [],
      site: "domestic",
      region: "ap-shanghai",
      expired: false,
      isolatedDaysLeft: null,
    });
    expect(healthyPayload.isolated_days_left).toBeUndefined();
  });

  it("拿不到环境信息时逐字段降级：plan_raw / env_alias 为空、alias 不编", () => {
    const payload = buildEnvCreditsPayload({
      envId: "env-unknown",
      envAlias: null,
      planRaw: null,
      usages: null,
      site: "intl",
      region: "ap-singapore",
    });

    expect(payload).toEqual({
      branch: "unknown",
      scope: "none",
      env_alias: null,
      env_id: "env-unknown",
      plan: null,
      plan_raw: null,
      site: "intl",
      current_region: "ap-singapore",
      balance: null,
    });
    expect(payload).not.toHaveProperty("credits");
    expect(payload).not.toHaveProperty("modules");
    expect(payload).not.toHaveProperty("spark");
  });
});

describe("buildEnvMetricsPayload（监控指标卡载荷）", () => {
  const METRICS_BASE = {
    envId: "env-demo",
    metricName: "FunctionError",
    site: "domestic",
    region: "ap-shanghai",
  };
  const summaryOf = (values: number[], times?: number[]) => ({
    sampleCount: values.length,
    max: values.length ? Math.max(...values) : null,
    min: values.length ? Math.min(...values) : null,
    avg: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null,
    latest: values.length ? values[values.length - 1] : null,
    peakTimestamp: times ? times[values.indexOf(Math.max(...values))] : null,
    allZero: values.length > 0 && values.every((v) => v === 0),
  });

  it("有数据：state=data、带上 latest/max/avg，并且 Curve 被抽样到上限内", () => {
    const values = Array.from({ length: 288 }, (_, i) => i);
    const payload = buildEnvMetricsPayload({
      ...METRICS_BASE,
      periodSeconds: 300,
      summary: summaryOf(values),
      curve: { NewValues: values },
    });

    expect(payload.kind).toBe("metrics");
    expect(payload.state).toBe("data");
    expect(payload.sample_count).toBe(288);
    expect(payload.latest).toBe(287);
    expect(payload.max).toBe(287);
    expect(payload.avg).toBeCloseTo(143.5, 3);
    expect(payload.period_seconds).toBe(300);
    // 抽样上限：288 → ≤ 48，且首尾一定被取到（否则曲线两端会缺角）
    expect(payload.spark?.length).toBeLessThanOrEqual(METRICS_SPARK_MAX_POINTS);
    expect(payload.spark?.[0].credits_value).toBe(0);
    expect(payload.spark?.[payload.spark.length - 1].credits_value).toBe(287);
    // Curve 原样不进载荷
    expect(payload).not.toHaveProperty("Curve");
    expect(payload).not.toHaveProperty("Summary");
  });

  it("全零 ⇒ state=noData（无流量），数值仍如实带上、不改成 null", () => {
    const values = [0, 0, 0, 0];
    const payload = buildEnvMetricsPayload({ ...METRICS_BASE, summary: summaryOf(values), curve: { Values: values } });
    expect(payload.state).toBe("noData");
    expect(payload.sample_count).toBe(4);
    expect(payload.max).toBe(0);
    expect(payload.latest).toBe(0);
  });

  // 零样本（sampleCount 明确为 0）⇒ noData：真的没有样本，"没有数据"是能证的那句。
  // 注意这里**不能**反过来断言 not.toBe("noData")——那只是在两个证不了的结论之间换一个。
  it("零样本 ⇒ noData（sampleCount 为 0 或缺失，且没有曲线）", () => {
    const explicitZero = buildEnvMetricsPayload({
      ...METRICS_BASE,
      summary: { sampleCount: 0 },
      curve: { NewValues: [] },
    });
    expect(explicitZero.state).toBe("noData");
    expect(explicitZero.sample_count).toBe(0);
    expect(explicitZero).not.toHaveProperty("spark");

    // 兜底口径：sampleCount 缺失 + 没有曲线 + 没有任何数字 ⇒ 也不得显示「有数据」
    const nothingAtAll = buildEnvMetricsPayload({ ...METRICS_BASE, summary: {}, curve: null });
    expect(nothingAtAll.state).toBe("noData");
    expect(nothingAtAll.sample_count).toBe(0);
  });

  it("不编数：summary 缺字段 ⇒ 相应字段为 null，不拿 0 兜底", () => {
    const payload = buildEnvMetricsPayload({ ...METRICS_BASE, summary: { sampleCount: 3 }, curve: { NewValues: [1, 2, 3] } });
    expect(payload.latest).toBeNull();
    expect(payload.max).toBeNull();
    expect(payload.avg).toBeNull();
    expect(payload.peak_time).toBeNull();
    // 有样本就不再是"无流量"
    expect(payload.state).toBe("data");
  });

  it("非有限数与长度不符的时间轴一律丢弃：不给值也不给时间", () => {
    const payload = buildEnvMetricsPayload({
      ...METRICS_BASE,
      summary: { sampleCount: 3 },
      curve: { NewValues: [1, Number.NaN, 3, "x"], Time: [1] },
    });
    expect(payload.spark?.map((p) => p.credits_value)).toEqual([1, 3]);
    expect(payload.spark?.every((p) => !("calc_time" in p))).toBe(true);
  });

  it("时间轴等长时给出可读时间（秒/毫秒两种口径都能读）", () => {
    const seconds = 1_760_000_000;
    const payload = buildEnvMetricsPayload({
      ...METRICS_BASE,
      summary: { sampleCount: 2, peakTimestamp: seconds },
      curve: { NewValues: [1, 5], Time: [seconds, seconds + 300] },
    });
    expect(payload.spark?.[0].calc_time).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(payload.peak_time).toBe(formatCurveTime(seconds));
    expect(formatCurveTime(seconds * 1000)).toBe(formatCurveTime(seconds));
  });

  // 修 1：状态判据只看曲线，摘要只作参考
  it("无曲线但有摘要数字 ⇒ 按有数据处理（不得出现「无流量」）", () => {
    const payload = buildEnvMetricsPayload({
      ...METRICS_BASE,
      summary: { sampleCount: 288, max: 5, avg: 2 },
      curve: null,
    });
    expect(payload.state).toBe("data");
    expect(payload.sample_count).toBe(288);
    expect(payload.max).toBe(5);
    expect(payload.avg).toBe(2);
    expect(payload).not.toHaveProperty("spark");
  });

  it("全零曲线 ⇒ 无流量（确实看到一段非空全零）", () => {
    const payload = buildEnvMetricsPayload({ ...METRICS_BASE, summary: { sampleCount: 3 }, curve: { NewValues: [0, 0, 0] } });
    expect(payload.state).toBe("noData");
  });

  it("摘要说 allZero 但曲线有非零 ⇒ 以曲线为准，不是无流量", () => {
    const payload = buildEnvMetricsPayload({
      ...METRICS_BASE,
      summary: { sampleCount: 3, allZero: true },
      curve: { NewValues: [0, 7, 0] },
    });
    expect(payload.state).toBe("data");
  });

  it("三个没人读的字段不再产出（start_time / end_time / min）", () => {
    const payload = buildEnvMetricsPayload({
      ...METRICS_BASE,
      summary: { sampleCount: 2, max: 9, min: 1, avg: 5, latest: 9 },
      curve: { NewValues: [1, 9] },
    });
    expect(payload).not.toHaveProperty("start_time");
    expect(payload).not.toHaveProperty("end_time");
    expect(payload).not.toHaveProperty("min");
    // 仍被读取的字段都还在
    expect(payload.max).toBe(9);
    expect(payload.avg).toBe(5);
    expect(payload.latest).toBe(9);
  });

  it("kind 缺省即 credits：用量载荷不带 kind 键（旧路径逐字不变）", () => {
    const credits = buildEnvCreditsPayload({ envId: "env-demo", usages: null, site: "domestic", region: "ap-shanghai" });
    expect(credits).not.toHaveProperty("kind");
    expect(buildEnvMetricsPayload({ ...METRICS_BASE, summary: summaryOf([]) }).kind).toBe("metrics");
  });
});

describe("账单聚合优先于分项求和（DescribeCreditsUsage）", () => {
  const base = {
    envId: "env-billing",
    planRaw: "baas_personal",
    usages: [SCF, COS],
    site: "domestic",
    region: "ap-shanghai",
    expired: false,
  };

  it("pickCreditsBilling：剥掉 Response、容忍扁平外形；三项都读不到才返回 null", () => {
    expect(pickCreditsBilling({ Response: { DeductValue: 10, ReportValue: 2 } })).toEqual({
      DeductValue: 10,
      ReportValue: 2,
    });
    expect(pickCreditsBilling({ DeductValue: 10 })).toEqual({ DeductValue: 10 });
    expect(pickCreditsBilling(null)).toBeNull();
    expect(pickCreditsBilling({ DeductValue: "10" })).toBeNull();
    expect(pickCreditsBilling({})).toBeNull();
  });

  it("账单给了套餐内用量就以它为准，不再拿分项凑（两者实测差 0.15%）", () => {
    const payload = buildEnvCreditsPayload({
      ...base,
      billing: { DeductValue: 31_700 },
    });

    // 分项之和是 42；账单是 31700 —— 必须听账单的
    expect(payload.credits).toEqual({ total: 40000, used: 31_700, source: "billing" });
    expect(payload.branch).toBe("normal");
  });

  it("配额耗尽时账单封顶到配额 ⇒ 结论落在 stopped；分项求和做不到这件事", () => {
    const summed = buildEnvCreditsPayload(base);
    const billed = buildEnvCreditsPayload({ ...base, billing: { DeductValue: 40000 } });

    expect(summed.credits?.used).toBe(42);
    expect(summed.branch).toBe("normal");
    expect(billed.credits).toEqual({ total: 40000, used: 40000, source: "billing" });
    expect(billed.branch).toBe("stopped");
  });

  it("资源包与按量如实带上，为 0 就不带", () => {
    const both = buildEnvCreditsPayload({
      ...base,
      billing: { DeductValue: 1000, ReportValue: 520.5, PackageDeductValue: 30 },
    });
    expect(both.credits).toEqual({
      total: 40000,
      used: 1000,
      source: "billing",
      payg: 520.5,
      package: 30,
    });

    const zeros = buildEnvCreditsPayload({
      ...base,
      billing: { DeductValue: 1000, ReportValue: 0, PackageDeductValue: 0 },
    });
    expect(zeros.credits).not.toHaveProperty("payg");
    expect(zeros.credits).not.toHaveProperty("package");
  });

  it("按 type 过滤过：账单是整周期全模块数，不能拿来当所选模块的用量", () => {
    const payload = buildEnvCreditsPayload({
      ...base,
      modulesFiltered: true,
      billing: { DeductValue: 40000, ReportValue: 900 },
    });

    // 子集查询不声称"套餐内用量"，所以连 source 都不标
    expect(payload.credits).toEqual({ used: 42 });
    expect(payload.branch).toBe("unknown");
  });

  it("账单读不到就退回分项求和，并标 source=detail", () => {
    const payload = buildEnvCreditsPayload({ ...base, billing: null });

    expect(payload.credits).toEqual({ total: 40000, used: 42, source: "detail" });
  });
});

describe("明细信号：结构化载荷只有聚合，层数要如实报", () => {
  const withDays = {
    Module: "FLEXDB",
    CreditsValue: 100,
    DeductValue: 40,
    MetricUsageDetail: [
      {
        MetricName: "Capacity",
        Unit: "MB",
        ResourceType: "FLEXDB",
        ValueDetailList: [
          { CalcTime: "2026-11-01", CreditsValue: 20 },
          { CalcTime: "2026-11-02", CreditsValue: 20 },
        ],
      },
    ],
  };

  it("带逐日明细 ⇒ 四层，并数出指标行与日行", () => {
    expect(summarizeUsageDetail([withDays])).toEqual({
      levels: ["module", "metric", "resource_type", "day"],
      metric_rows: 1,
      day_rows: 2,
    });
  });

  it("只有指标行（needUsageDetails=false）⇒ 三层，不谎报有天级数据", () => {
    expect(summarizeUsageDetail([{ ...withDays, MetricUsageDetail: [{ ValueDetailList: [] }] }])).toEqual({
      levels: ["module", "metric", "resource_type"],
      metric_rows: 1,
      day_rows: 0,
    });
  });

  it("没有指标明细 ⇒ 整键缺省（不编一个空壳）", () => {
    expect(summarizeUsageDetail([{ Module: "SCF", CreditsValue: 5, DeductValue: 5 }])).toBeUndefined();
    expect(summarizeUsageDetail(null)).toBeUndefined();
  });
});

describe("默认回执裁剪（needUsageDetails 默认 false）", () => {
  const full: CreditsUsageLike[] = [
    {
      Module: "TDSQL",
      CreditsValue: 100,
      DeductValue: 90,
      MetricUsageDetail: [
        {
          MetricName: "Capacity",
          ResourceType: "TDSQL",
          Unit: "MB",
          Value: 2048,
          CreditsValue: 80,
          DeductValue: 72,
          ValueDetailList: [
            { CalcTime: "2026-11-01", CreditsValue: 40 },
            { CalcTime: "2026-11-02", CreditsValue: 40 },
          ],
        },
        {
          // 有量、没扣点数：保留（它解释"有这个用量但没花点数"）
          MetricName: "Flux",
          ResourceType: "NAT",
          Unit: "Byte",
          Value: 13976221,
          CreditsValue: 0,
          ValueDetailList: [],
        },
        {
          // 全 0：整条不要
          MetricName: "EmptyMetric",
          CreditsValue: 0,
          Value: 0,
          ValueDetailList: [],
        },
        { CreditsValue: 20 },
      ],
    },
    {
      // 模块本身全 0 且没有可用指标 ⇒ 整条不要
      Module: "SCF",
      CreditsValue: 0,
      DeductValue: 0,
      MetricUsageDetail: [{ MetricName: "Invocations", CreditsValue: 0, Value: 0 }],
    },
  ];

  it("只剩模块一层：指标与逐日都不带，但键名与云 API 同形、空数组保留", () => {
    const receipt = trimUsageForReceipt(full);
    expect(receipt).toHaveLength(1);
    const [row] = receipt ?? [];
    expect(row.Module).toBe("TDSQL");
    expect(row.CreditsValue).toBe(100);
    expect(row.DeductValue).toBe(90);
    // 键留着、值为空：按 MetricUsageDetail 读的地方不会缺键，空数组本身就是"这层没给你"
    expect(row.MetricUsageDetail).toEqual([]);
    expect(row).not.toHaveProperty("BillingCycleType");
  });

  it("裁过之后回执里数不出指标层，深度信号改由上游数据提供", () => {
    // 回执侧：一条指标都没有，所以数不出层
    expect(summarizeUsageDetail(trimUsageForReceipt(full))).toBeUndefined();
    // 上游侧：四层都在（env.ts 用这份数，避免模型以为工具最多给到模块）
    expect(summarizeUsageDetail(full)).toEqual({
      levels: ["module", "metric", "resource_type", "day"],
      metric_rows: 5,
      day_rows: 2,
    });
  });

  it("空输入与全空结果都给 undefined，不编空壳", () => {
    expect(trimUsageForReceipt(null)).toBeUndefined();
    expect(trimUsageForReceipt([])).toBeUndefined();
    expect(trimUsageForReceipt([{ Module: "SCF", CreditsValue: 0 }])).toBeUndefined();
  });

  it("逐日合计只给最近 7 天，按时间升序，键名对齐云 API 风格", () => {
    const days: CreditsUsageLike["MetricUsageDetail"] = [
      {
        MetricName: "Capacity",
        CreditsValue: 36,
        ValueDetailList: Array.from({ length: 10 }, (_unused, index) => ({
          CalcTime: `2026-11-${String(index + 1).padStart(2, "0")}`,
          CreditsValue: index + 1,
        })),
      },
    ];
    const daily = buildReceiptDailyTotals([{ Module: "TDSQL", CreditsValue: 55, MetricUsageDetail: days }]);
    expect(daily).toHaveLength(RECEIPT_DAILY_DAYS);
    expect(daily?.[0]).toEqual({ CalcTime: "2026-11-04", CreditsValue: 4 });
    expect(daily?.[RECEIPT_DAILY_DAYS - 1]).toEqual({ CalcTime: "2026-11-10", CreditsValue: 10 });
    // 一天都没有 ⇒ 不给（空数组会被读成"这几天是 0"）
    expect(buildReceiptDailyTotals([{ Module: "SCF", CreditsValue: 0 }])).toBeUndefined();
  });
});
