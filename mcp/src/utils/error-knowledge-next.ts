import { getErrorCategory, type ErrorCategory } from "./error-codes.js";
import type { ToolNextStep } from "./tool-result.js";

/**
 * 失败回执里的「下一步查文档」提示。
 *
 * 报错时模型习惯去翻项目文件、CLI 源码或通用搜索，而不是查 CloudBase 自己的
 * Skill 与官方文档。这里在统一错误出口补一组可直接照抄的调用：
 * - 结构化 payload 走 `nextActions`，与已有的 `next_step` 并存、互不覆盖；
 * - 纯文本回执走 `appendKnowledgeHint`，只改客户端文本，不改上报用的 message，
 *   保持按错误文案聚合的遥测稳定。
 *
 * 判据只看错误码的分类（分类真源在 error-codes.ts）。没有结构化错误码时不挂，
 * 不按报错文案猜，因为云 API 声明 Message 可能随时变更。
 */

/** 查文档能改变下一步动作的分类；权限、需人确认、资源不存在不在此列。 */
const DOC_RELEVANT_CATEGORIES: ReadonlySet<ErrorCategory> = new Set([
  "invalid_argument",
  "precondition",
  "unavailable",
  "internal",
]);

/**
 * skillName 是运行时从本地 skills 目录读出来的枚举，不能在提示里写死某个 skill 名：
 * 没装该 skill 的环境里这个参数不合法。不带 skillName 的 mode=skill 会返回完整目录，
 * 让调用方按适用场景自己挑。
 */
export function buildKnowledgeNext(code?: string): ToolNextStep[] {
  if (!code) return [];
  const category = getErrorCategory(code);
  if (!category || !DOC_RELEVANT_CATEGORIES.has(category)) return [];
  return [
    {
      tool: "searchKnowledgeBase",
      action: "skill",
      suggested_args: { mode: "skill" },
    },
    {
      tool: "searchKnowledgeBase",
      action: "searchDocs",
      suggested_args: { mode: "docs", action: "searchDocs", query: code },
    },
  ];
}

/** 文案与 nextActions 同源，避免两处各写一份调用参数。 */
export function formatKnowledgeHint(code: string): string {
  const calls = buildKnowledgeNext(code)
    .map((step) => {
      const args = Object.entries(step.suggested_args ?? {})
        .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
        .join(", ");
      return `searchKnowledgeBase(${args})`;
    })
    .join("\n");
  return [
    "🔎 下一步：先查 CloudBase Skill 与官方文档，确认用法后再决定是否重试，不要原样重试同一个调用。",
    calls,
  ].join("\n");
}

/** 只给客户端文本追加提示；遥测、debug、logger 使用的 message 保持原样。 */
export function appendKnowledgeHint(text: string, code?: string): string {
  if (!code || buildKnowledgeNext(code).length === 0) return text;
  return `${text}\n\n${formatKnowledgeHint(code)}`;
}
