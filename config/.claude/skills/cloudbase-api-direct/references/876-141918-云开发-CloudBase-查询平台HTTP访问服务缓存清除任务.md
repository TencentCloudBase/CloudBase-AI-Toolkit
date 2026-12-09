[API 中心](/document/api)

## 查询平台HTTP访问服务缓存清除任务

最近更新时间：2026-12-09 03:35:07

-   微信扫一扫 
-   QQ
-   新浪微博
-   复制链接
    
    链接复制成功
    

_我的收藏_

## 1\. 接口描述

接口请求域名： tcb.tencentcloudapi.com 。

本接口DescribePlatformHTTPServiceCachePurgeTask为只读查询，不修改任何缓存或平台资源，仅返回指定平台下域名缓存刷新任务的状态与时间等信息。通过PurgePlatformHTTPServiceCache清除域名缓存后，可通过此接口传入任务id可查询清除任务状态、时间、缓存类型等信息。也可通过此接口查询历史任务记录。

默认接口请求频率限制：20次/秒。

推荐使用 API Explorer

[点击调试](https://console.cloud.tencent.com/api/explorer?Product=tcb&Version=2018-06-08&Action=DescribePlatformHTTPServiceCachePurgeTask)

API Explorer 提供了在线调用、签名验证、SDK 代码生成和快速检索接口等能力。您可查看每次调用的请求内容和返回结果以及自动生成 SDK 调用示例。

## 2\. 输入参数

以下请求参数列表仅列出了接口请求参数和部分公共参数，完整公共参数列表见 [公共请求参数](/document/api/876/34812) 。

| 参数名称 | 必选 | 类型 | 描述 |
| --- | --- | --- | --- |
| Action | 是 | String | [公共参数](/document/api/876/34812) ，本接口取值：DescribePlatformHTTPServiceCachePurgeTask。 |
| Version | 是 | String | [公共参数](/document/api/876/34812) ，本接口取值：2018-06-08。 |
| Region | 否 | String | [公共参数](/document/api/876/34812) ，本接口不需要传递此参数。 |
| PlatformId | 是 | String | 
平台id

  
示例值：pf- ****\*\***** 6m3 |
| Domain | 是 | String | 

HTTPService域名

  
示例值：_.**********\*\***********_.cn |
| CacheType | 否 | String | 

缓存类型

枚举值：

-   EO： EO缓存
-   CDN： CDN缓存

默认值：EO

  
示例值：EO |
| TaskId | 否 | String | 

任务id，PurgeHTTPServiceCache返回的TaskId，可选

  
示例值： **\*\*\*** q3cim |
| PurgeType | 否 | String | 

按刷新类型过滤

枚举值：

-   PURGE\_URL： URL 刷新
-   PURGE\_PREFIX： 目录刷新
-   PURGE\_HOST： Hostname 刷新

  
示例值：PURGE\_URL |
| StartTime | 否 | [Timestamp ISO8601](/document/api/876/78570) | 

查询开始时间，TaskId为空时，默认开始时间是7天前

参数格式：格式 YYYY-MM-DDTHH:mm:ss±HH:mmZ，时区为 UTC+0

  
示例值：2026-12-02T06:24:57Z |
| EndTime | 否 | [Timestamp ISO8601](/document/api/876/78570) | 

查询结束时间，TaskId为空时，默认结束时间是当前

参数格式：格式 YYYY-MM-DDTHH:mm:ss±HH:mmZ，时区为 UTC+0

  
示例值：2026-12-02T06:24:57Z |
| Offset | 否 | Integer | 

分页偏移量。默认 0

  
示例值：0 |
| Limit | 否 | Integer | 

分页限制。默认20，最大值1000

  
示例值：100 |

## 3\. 输出参数

| 参数名称 | 类型 | 描述 |
| --- | --- | --- |
| Tasks | Array of [HTTPServiceCachePurgeTask](/document/api/876/34822#HTTPServiceCachePurgeTask) | 
任务列表

 |
| TotalCount | Integer | 

域名总数，分页查询使用总数判断是否已经拉取到所有数据

  
示例值：1 |
| RequestId | String | 唯一请求 ID，由服务端生成，每次请求都会返回（若请求因其他原因未能抵达服务端，则该次请求不会获得 RequestId）。定位问题时需要提供该次请求的 RequestId。 |

## 4\. 示例

### 示例1 查询域名清除缓存任务信息

#### 输入示例

```
POST / HTTP/1.1
Host: tcb.tencentcloudapi.com
Content-Type: application/json
X-TC-Action: DescribePlatformHTTPServiceCachePurgeTask
<公共请求参数>

{
    "PlatformId": "pf-**********6m3",
    "Domain": "*.***********************.cn",
    "CacheType": "EO",
    "TaskId": "*******q3cim",
    "PurgeType": "PURGE_URL",
    "StartTime": "2026-12-02T06:24:57Z",
    "EndTime": "2026-12-02T06:24:57Z",
    "Offset": 0,
    "Limit": 100
}
```

#### 输出示例

```json
{
    "Response": {
        "Tasks": [
            {
                "CacheType": "EO",
                "CreateTime": "2026-12-02T06:24:57Z",
                "Method": "DELETE",
                "PurgeType": "PURGE_URL",
                "Status": "SUCCESS",
                "Targets": [
                    "https://a.**********************u.cn/cloudbaseenv.json"
                ],
                "TaskId": "*******q3cim",
                "UpdateTime": "2026-12-02T06:25:12Z"
            }
        ],
        "TotalCount": 1,
        "RequestId": "36519024-5cfa-471d-8318-181941b21503"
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
| FailedOperation.ThirdServiceError | 请求第三方服务，第三方服务返回报错信息 |
| InternalError | 内部错误。 |
| InternalError.Database | 数据库错误。 |
| InternalError.Timeout | 服务超时。 |
| InvalidParameter | 参数格式或类型错误，如 Uin、EnvId、Domain 缺失或非法。 |
| InvalidParameter.EnvId | 环境ID非法。 |
| ResourceNotFound | 资源不存在。 |
| ResourceNotFound.HTTPServiceDomain | HTTP访问服务域名不存在 |