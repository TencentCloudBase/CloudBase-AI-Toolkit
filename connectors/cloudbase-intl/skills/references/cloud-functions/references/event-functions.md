# Event Functions Reference

Use this reference when the task is clearly about an Event Function (`exports.main(event, context)`) rather than an HTTP Function.

## Runtime and packaging facts

- Runtime is fixed at creation time and cannot be changed later.
- Check the environment's function backend before choosing a runtime via `queryFunctions(action="getFunctionRuntimes")` or `queryEnv(action="info")` (`EnvInfo.FunctionBackend` / `EnvInfo.FunctionRuntimes`):
  - **`function_v2` backend**: currently only supports `Nodejs24.11` (default `Nodejs24.11`). Older Node.js versions (e.g. `Nodejs18.15`, `Nodejs20.19`) and non-Node runtimes are rejected. Instance specs (`func.memorySize`) support only 3 tiers: `1024` (0.5 vCPU / 1 GB, 0.5 CU/h, default), `2048` (1 vCPU / 2 GB, 1 CU/h), and `3072` (2 vCPU / 4 GB, 2 CU/h — pass `3072` for 4 GB). `function_v2` supports VPC configuration when `vpcId`, `subnetId`, and `securityGroupId` are provided together, and does not support timer triggers, fixed egress IP (`eipConfig`), or `codeSecret`.
  - **SCF backend (`"scf"`)**: supports `Nodejs24.11`, `Nodejs22.21`, `Nodejs20.19`, `Nodejs18.15`, etc. (plus Python/PHP/Java/Go). For SCF environments, `Nodejs18.15` or `Nodejs20.19` remain widely compatible defaults.
- Event Functions auto-install dependencies from `package.json` during deployment, so you normally do not ship `node_modules`.
- The function root path must point to the parent directory that contains the function folder.

## Minimal structure

```text
cloudfunctions/
└── myFunction/
    ├── index.js
    └── package.json
```

```javascript
exports.main = async (event, context) => {
  return {
    code: 0,
    message: "ok",
    data: { event }
  };
};
```

## Create or update flow

### Create

Use `manageFunctions(action="createFunction")` and make the function type explicit.

```javascript
manageFunctions({
  action: "createFunction",
  func: {
    name: "myFunction",
    type: "Event",
    runtime: "Nodejs18.15",
    timeout: 30
  },
  functionRootPath: "/absolute/path/to/cloudfunctions"
});
```

### Update code

Use `manageFunctions(action="updateFunctionCode")` when only code changes.

```javascript
manageFunctions({
  action: "updateFunctionCode",
  functionName: "myFunction",
  functionRootPath: "/absolute/path/to/cloudfunctions"
});
```

### Key reminders

- `updateFunctionCode` does not change runtime.
- If runtime must change, recreate the function.
- Prefer MCP management tools when available; if MCP tools are missing in this session, use `tcb fn deploy` via `cloudbase-cli` (see guideline `tooling-fallback.md`).

## Invocation patterns

### Web

```javascript
import cloudbase from "@cloudbase/js-sdk";

const app = cloudbase.init({ env: "your-env-id" });
const result = await app.callFunction({
  name: "myFunction",
  data: { userId: "123" }
});
```

### Mini Program

```javascript
const result = await wx.cloud.callFunction({
  name: "myFunction",
  data: { userId: "123" }
});
```

### Node.js backend

```javascript
const tcb = require("@cloudbase/node-sdk");
const app = tcb.init({ env: "your-env-id" });

const result = await app.callFunction({
  name: "myFunction",
  data: { userId: "123" }
});
```

### Raw HTTP API

Use the CloudBase HTTP API only when the task is explicitly about raw API invocation.

```text
https://{envId}.api.intl.tcloudbasegateway.com/v1/functions/{functionName}
```

This path requires authentication and belongs with the `http-api-cloudbase` skill, not browser-facing anonymous access.

## Reading the return value

`callFunction` resolves to a response object. What the cloud function returned is **not** that response — it sits one level down, in `result`.

```text
response               SDK layer
├── result             the cloud function's return value
│   └── data           only if the function chose that shape
└── requestId          identifies the call in logs
```

On the Web SDK (`@cloudbase/js-sdk`) the response may also carry `code` and `message` for SDK-level failures; they are absent on success. The Node.js SDK (`@cloudbase/node-sdk`) resolves to `{ result, requestId }` and throws when the function fails. Fields such as `code`, `message`, and `data` inside `result` are defined by the function itself — the SDK does not interpret or validate them.

`result` can be a JSON string instead of an object. Pass `parse: true` in the call options to have the Web SDK parse object return values, or normalize before reading:

```javascript
const res = await app.callFunction({
  name: "myFunction",
  data: { userId: "123" },
  parse: true
});

const payload = typeof res.result === "string"
  ? JSON.parse(res.result)
  : res.result;

if (payload.code === 0) {
  // payload.data is the business data
}
```

Keep the status check and the field reads on the same object. If a helper unwraps `result` into `data`, the object it returns has no status fields of its own.

## Common patterns

### Error handling

```javascript
exports.main = async (event, context) => {
  try {
    const result = await doWork(event);
    return {
      code: 0,
      message: "Success",
      data: result
    };
  } catch (error) {
    return {
      code: -1,
      message: error.message,
      data: null
    };
  }
};
```

### Environment variables

```javascript
exports.main = async () => {
  const apiKey = process.env.API_KEY;
  const envId = process.env.ENV_ID;
  return { apiKeyExists: Boolean(apiKey), envId };
};
```

## When to stop and reroute

- If the user wants a long-lived HTTP service, SSE, or WebSocket server, reroute to HTTP Functions or CloudRun.
- If the user wants browser SDK auth or UI login, reroute to the relevant auth skill.
- If the user wants MySQL or document database schema design, reroute to the data skills instead of forcing it into a function tutorial.
