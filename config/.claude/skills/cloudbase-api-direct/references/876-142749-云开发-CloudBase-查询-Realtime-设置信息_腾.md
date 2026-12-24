[API 中心](/document/api)

## 查询 Realtime 设置信息

最近更新时间：2026-12-24 02:49:45

-   微信扫一扫 
-   QQ
-   新浪微博
-   复制链接
    
    链接复制成功
    

_我的收藏_

## 1\. 接口描述

接口请求域名： tcb.tencentcloudapi.com 。

查询 Realtime 配置信息，包括冻结状态，连接数量、消息频率、消息大小等设置

默认接口请求频率限制：20次/秒。

推荐使用 API Explorer

[点击调试](https://console.cloud.tencent.com/api/explorer?Product=tcb&Version=2018-06-08&Action=DescribePGRealtimeSettings)

API Explorer 提供了在线调用、签名验证、SDK 代码生成和快速检索接口等能力。您可查看每次调用的请求内容和返回结果以及自动生成 SDK 调用示例。

## 2\. 输入参数

以下请求参数列表仅列出了接口请求参数和部分公共参数，完整公共参数列表见 [公共请求参数](/document/api/876/34812) 。

| 参数名称 | 必选 | 类型 | 描述 |
| --- | --- | --- | --- |
| Action | 是 | String | [公共参数](/document/api/876/34812) ，本接口取值：DescribePGRealtimeSettings。 |
| Version | 是 | String | [公共参数](/document/api/876/34812) ，本接口取值：2018-06-08。 |
| Region | 否 | String | [公共参数](/document/api/876/34812) ，本接口不需要传递此参数。 |
| EnvId | 是 | String | 
云开发环境id

  
示例值：ma\*\*\*\*-d1gwjmgcb793fde86 |

## 3\. 输出参数

| 参数名称 | 类型 | 描述 |
| --- | --- | --- |
| Suspend | Boolean | 
是否挂起。 **全局生效** (所有节点):设为 true 时立即断开该全部在线 WebSocket 连接,拒绝新连接(HTTP 403 `Realtime was disabled for this tenant`),并禁用服务端广播 API。设为 false 恢复。任何 suspend 值的变化都会触发一次断连(客户端需重连)。

默认值：false

  
示例值：false |
| PrivateOnly | Boolean | 

仅允许 private 频道。设为 true 后,客户端无法 join 带 `public:` 前缀的频道(全部走 `private:` 前缀 + RLS 鉴权)。

默认值：false

  
示例值：false |
| PresenceEnabled | Boolean | 

presence 总开关。设为 false 时客户端对频道的 presence join 请求被拒绝。

默认值：false

  
示例值：false |
| MaxConcurrentUsers | Integer | 

最大并发用户数(按用户统计,同一用户多连接合并计数)。超限时新连接被拒。压测/生产口径可调(如 50000)。

默认值：200

  
示例值：200 |
| MaxEventsPerSecond | Integer | 

每秒最大事件数(所有客户端 broadcast 事件计数总和)。超限返回 `RealtimeSubscribeConflictError` / 429 限流。

默认值：100

  
示例值：100 |
| MaxJoinsPerSecond | Integer | 

每秒最大 join 数。超限新 join 被限流。容量口径:按重连风暴规模预留(如 40000 在线 / 30s 重连 ≈ 1300/s,配 3000 = 2 倍余量)。

默认值：100

  
示例值：100 |
| MaxBytesPerSecond | Integer | 

每秒最大消息字节数(所有广播负载流量)。超限消息被拒。

默认值：100000

  
示例值：100000 |
| MaxChannelsPerClient | Integer | 

单客户端最大频道数。超限时该客户端无法 join 更多频道。

默认值：100

  
示例值：100 |
| MaxPresenceEventsPerSecond | Integer | 

每秒最大 presence 事件数(所有客户端 track/untrack 计数总和)。超限 presence 变更被拒。

默认值：1000

  
示例值：1000 |
| MaxPayloadSizeInKB | Integer | 

单条消息最大负载(KB)。超限消息被拒。

默认值：3000

  
示例值：3000 |
| ConnectionPool | Integer | 

数据库连接池大小(供 RLS 鉴权查询使用)。每个客户端 join 需从池中借用一个连接执行鉴权查询,池满时 join 排队(表现为 join 延迟上升)。

默认值：1

  
示例值：2 |
| PostgresChangesPool | Integer | 

CDC(postgres\_changes)专用数据库连接池大小,与广播/鉴权池隔离。影响 postgres\_changes 订阅的读写与轮询吞吐。

默认值：1

  
示例值：4 |
| UpdatedTime | [Timestamp ISO8601](/document/api/876/78570) | 

编辑更新时间

参数格式：ISO8601 格式，格式 格式 YYYY-MM-DDTHH:mm:ssZ

  
示例值：2026-10-15T07:11:16Z |
| CreatedTime | [Timestamp ISO8601](/document/api/876/78570) | 

创建时间

参数格式：ISO8601 格式，格式 格式 YYYY-MM-DDTHH:mm:ssZ

  
示例值：2026-10-13T08:32:58Z |
| RequestId | String | 唯一请求 ID，由服务端生成，每次请求都会返回（若请求因其他原因未能抵达服务端，则该次请求不会获得 RequestId）。定位问题时需要提供该次请求的 RequestId。 |

## 4\. 示例

### 示例1 查询 Realtime 配置信息

#### 输入示例

```
POST / HTTP/1.1
Host: tcb.tencentcloudapi.com
Content-Type: application/json
X-TC-Action: DescribePGRealtimeSettings
<公共请求参数>

{
    "EnvId": "ma****-d1gwjmgcb793fde86"
}
```

#### 输出示例

```json
{
    "Response": {
        "ConnectionPool": 2,
        "CreatedTime": "2026-10-13T08:32:58Z",
        "MaxBytesPerSecond": 100000,
        "MaxChannelsPerClient": 100,
        "MaxConcurrentUsers": 200,
        "MaxEventsPerSecond": 100,
        "MaxJoinsPerSecond": 100,
        "MaxPayloadSizeInKB": 3000,
        "MaxPresenceEventsPerSecond": 1000,
        "PostgresChangesPool": 4,
        "PresenceEnabled": false,
        "PrivateOnly": false,
        "Suspend": false,
        "UpdatedTime": "2026-10-15T07:11:16Z",
        "RequestId": "a29fc5ea-6396-44fe-bbc4-58ed86930ef0"
    }
}
```

## 5\. 开发者资源

### 腾讯云 API 平台

[腾讯云 API 平台](https://cloud.tencent.com/api) 是综合 API 文档、错误码、API Explorer 及 SDK 等资源的统一查询平台，方便您从同一入口查询及使用腾讯云提供的所有 API 服务。

### API Inspector

用户可通过 [API Inspector](https://cloud.tencent.com/document/product/1278/49361) 查看控制台每一步操作关联的 API 调用情况，并自动生成各语言版本的 API 代码，也可前往 [API Explorer](https://cloud.tencent.com/document/product/1278/46697) 进行在线调试。

### SDK

云 API 3.0 提供了配套的开发工具集（SDK），支持多种编程语言，能更方便的调用 API。

-   Tencent Cloud SDK 3.0 for Python: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-python/-/blob/master/tencentcloud/tcb/v20180608/tcb_client.py), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-python/blob/master/tencentcloud/tcb/v20180608/tcb_client.py), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-python/blob/master/tencentcloud/tcb/v20180608/tcb_client.py)
-   Tencent Cloud SDK 3.0 for Java: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-java/-/blob/master/src/main/java/com/tencentcloudapi/tcb/v20180608/TcbClient.java), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-java/blob/master/src/main/java/com/tencentcloudapi/tcb/v20180608/TcbClient.java), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-java/blob/master/src/main/java/com/tencentcloudapi/tcb/v20180608/TcbClient.java)
-   Tencent Cloud SDK 3.0 for PHP: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-php/-/blob/master/src/TencentCloud/Tcb/V20180608/TcbClient.php), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-php/blob/master/src/TencentCloud/Tcb/V20180608/TcbClient.php), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-php/blob/master/src/TencentCloud/Tcb/V20180608/TcbClient.php)
-   Tencent Cloud SDK 3.0 for Go: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-go/-/blob/master/tencentcloud/tcb/v20180608/client.go), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-go/blob/master/tencentcloud/tcb/v20180608/client.go), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-go/blob/master/tencentcloud/tcb/v20180608/client.go)
-   Tencent Cloud SDK 3.0 for Node.js: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-nodejs/-/blob/master/src/services/tcb/v20180608/tcb_client.ts), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-nodejs/blob/master/src/services/tcb/v20180608/tcb_client.ts), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-nodejs/blob/master/src/services/tcb/v20180608/tcb_client.ts)
-   Tencent Cloud SDK 3.0 for.NET: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-dotnet/-/blob/master/TencentCloud/Tcb/V20180608/TcbClient.cs), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-dotnet/blob/master/TencentCloud/Tcb/V20180608/TcbClient.cs), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-dotnet/blob/master/TencentCloud/Tcb/V20180608/TcbClient.cs)
-   Tencent Cloud SDK 3.0 for C++: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-cpp/-/blob/master/tcb/src/v20180608/TcbClient.cpp), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-cpp/blob/master/tcb/src/v20180608/TcbClient.cpp), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-cpp/blob/master/tcb/src/v20180608/TcbClient.cpp)
-   Tencent Cloud SDK 3.0 for Ruby: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-ruby/-/blob/master/tencentcloud-sdk-tcb/lib/v20180608/client.rb), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-ruby/blob/master/tencentcloud-sdk-tcb/lib/v20180608/client.rb), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-ruby/blob/master/tencentcloud-sdk-tcb/lib/v20180608/client.rb)

### 命令行工具

-   [Tencent Cloud CLI 3.0](https://cloud.tencent.com/document/product/440/6176)

## 6\. 错误码

以下仅列出了接口业务逻辑相关的错误码，其他错误码详见 [公共错误码](/document/api/876/34823#.E5.85.AC.E5.85.B1.E9.94.99.E8.AF.AF.E7.A0.81) 。

| 错误码 | 描述 |
| --- | --- |
| FailedOperation.OperationTimeout | 操作超时 |
| InvalidParameter.ResourceNotFound | 非法参数，资源不存在 |