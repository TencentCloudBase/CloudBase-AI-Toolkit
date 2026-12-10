/**
 * 云函数 ZIP 两段式部署：服务端签发上传地址后的回执校验。
 *
 * 阶段 A 由服务端签发上传地址：function_v2 用 tcb.GetTempCosInfo 的 PutUrl，
 * SCF 用 scf.GetTempCosInfo 的 Sign。调用方自行 PUT 代码包，阶段 B 把对象名
 * 作为 SDK 的 `TempCosObjectName` 回传。平台读自己的临时桶，不需要调用方
 * CAM 凭据去 assume role 环境桶。
 *
 * 校验必须是无状态的：托管形态每个请求新建 transport、可由多副本承载，任何
 * 「本进程签过哪些对象名」的登记表都会在跨进程时把正常部署误判成非法。
 * 因此这里只挡住明显不是服务端对象名的输入，对象归属由平台在阶段 B 校验。
 */

/** 服务端对象名的长度上限，留出余量以容纳带日期与路径的临时桶 key。 */
export const TEMP_COS_OBJECT_NAME_MAX_LENGTH = 512;

/**
 * SCF 平台临时桶的地域前缀表与 AppId，镜像 `@cloudbase/manager-node` 的
 * `SCF_TEMP_COS`（`lib/constant.js`）。
 *
 * 刻意不 import SDK：顶层 `lib/index.js` 不导出该常量，深层 `lib/constant.js`
 * 旁边没有 `.d.ts`（类型声明在 `types/constant.d.ts`，package.json 也没有
 * `exports` / `typesVersions`），静态导入过不了 tsc（TS7016）。
 *
 * 副本会过期，所以由 `function-upload-receipt.test.ts` 在测试期读 SDK 真值
 * 逐字比对：上游增删地域时 CI 会红，而不是这里静默落后。
 */
export const SCF_TEMP_COS_REGION_PREFIX: Readonly<Record<string, string>> = {
  "ap-shanghai": "sh",
  "ap-guangzhou": "gz",
  "ap-beijing": "bj",
  "ap-singapore": "sg",
};

/** SCF 平台临时桶所属的 AppId（同上，镜像 SDK）。 */
export const SCF_TEMP_COS_APP_ID = "1253665819";

/**
 * 取该地域的 SCF 临时桶前缀；未知地域返回 undefined。
 *
 * 未知地域不能猜：拼错的桶名只会让调用方的 PUT 拿到一个指向别处的 403/404，
 * MCP 这侧既看不到也解释不了。查表和取前缀是同一次查找，调用方拿到的
 * 就是拼 URL 用的那个值，不存在「检查的键」和「实际用的键」不是同一个。
 */
export function resolveScfTempCosRegionPrefix(
  region: string,
): string | undefined {
  return Object.hasOwn(SCF_TEMP_COS_REGION_PREFIX, region)
    ? SCF_TEMP_COS_REGION_PREFIX[region]
    : undefined;
}

/**
 * 阶段 A 的 FileName 只用于让服务端生成可读的对象名。
 * functionName 必须收窄到安全字符，未给时用固定的 `code.zip`。
 */
export function buildFunctionUploadFileName(functionName?: string): string {
  if (!functionName) return "code.zip";
  const safe = /^[A-Za-z0-9_-]{1,60}$/.test(functionName)
    ? functionName
    : "code";
  return `${safe}.zip`;
}

/** 判断服务端返回的对象名是否符合可回传的形状。 */
export function isTempCosObjectName(value: string): boolean {
  if (!value || value !== value.trim()) return false;
  if (value.length > TEMP_COS_OBJECT_NAME_MAX_LENGTH) return false;
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  if (value.includes("\\")) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) return false;
  if (value.split("/").some((part) => part === "." || part === "..")) {
    return false;
  }
  return true;
}
