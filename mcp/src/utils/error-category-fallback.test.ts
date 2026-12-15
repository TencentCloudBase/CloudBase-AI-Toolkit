import { describe, expect, it } from "vitest";
import { getErrorCategory } from "./error-codes.js";
import { resolveEventCategory } from "./tool-wrapper.js";

describe("resolveEventCategory", () => {
  it("登记表已登记的码优先用登记表类别", () => {
    expect(getErrorCategory("PG_SQL_EXEC_FAILED")).toBe("invalid_argument");
    expect(resolveEventCategory("PG_SQL_EXEC_FAILED")).toBe("invalid_argument");
    expect(resolveEventCategory("PG_NOT_READY")).toBe("precondition");
    expect(resolveEventCategory("AuthFailure.UnauthorizedOperation")).toBe("permission");
  });

  it("未登记透传码按最长前缀族兜底，不被短前缀遮蔽", () => {
    expect(resolveEventCategory("FailedOperation.Timeout")).toBe("unavailable");
    expect(resolveEventCategory("FailedOperation.OperationTimeout")).toBe("unavailable");
    expect(resolveEventCategory("FailedOperation.DatabaseExecSqlError")).toBe("invalid_argument");
    expect(resolveEventCategory("InvalidParameterValue.Query")).toBe("invalid_argument");
    expect(resolveEventCategory("ResourceNotFound.Function")).toBe("not_found");
    expect(resolveEventCategory("UnauthorizedOperation.NoPermission")).toBe("permission");
    expect(resolveEventCategory("ResourceUnavailable.ResourceIsolated")).toBe("precondition");
  });

  it("拿不到类别时不写假值", () => {
    expect(resolveEventCategory("SOMETHING_ELSE")).toBeUndefined();
  });
});
