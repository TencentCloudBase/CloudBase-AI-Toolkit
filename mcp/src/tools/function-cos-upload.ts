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
