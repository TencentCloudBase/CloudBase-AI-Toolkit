[API 中心](/document/api)

## 查询支持的数据库版本

最近更新时间：2026-07-10 02:36:24

-   微信扫一扫 
-   QQ
-   新浪微博
-   复制链接
    
    链接复制成功
    

_我的收藏_

## 1\. 接口描述

接口请求域名： postgres.tencentcloudapi.com 。

本接口（DescribeDBVersions）用于查询支持的数据库版本。

默认接口请求频率限制：1000次/秒。

推荐使用 API Explorer

[点击调试](https://console.cloud.tencent.com/api/explorer?Product=postgres&Version=2017-03-12&Action=DescribeDBVersions)

API Explorer 提供了在线调用、签名验证、SDK 代码生成和快速检索接口等能力。您可查看每次调用的请求内容和返回结果以及自动生成 SDK 调用示例。

## 2\. 输入参数

以下请求参数列表仅列出了接口请求参数和部分公共参数，完整公共参数列表见 [公共请求参数](/document/api/409/16764) 。

| 参数名称 | 必选 | 类型 | 描述 |
| --- | --- | --- | --- |
| Action | 是 | String | [公共参数](/document/api/409/16764) ，本接口取值：DescribeDBVersions。 |
| Version | 是 | String | [公共参数](/document/api/409/16764) ，本接口取值：2017-03-12。 |
| Region | 是 | String | [公共参数](/document/api/409/16764) ，详见产品支持的 [地域列表](/document/api/409/16764#.E5.9C.B0.E5.9F.9F.E5.88.97.E8.A1.A8) 。 |
| StorageType | 否 | String | 
实例存储类型，根据磁盘类型返回支持的版本

枚举值：

-   PHYSICAL\_LOCAL\_SSD： 物理机本地ssd硬盘
-   CLOUD\_PREMIUM： 高性能云硬盘
-   CLOUD\_SSD： ssd云硬盘
-   CLOUD\_HSSD： 增强型ssd云硬盘

默认值：PHYSICAL\_LOCAL\_SSD

  
示例值：PHYSICAL\_LOCAL\_SSD |

## 3\. 输出参数

| 参数名称 | 类型 | 描述 |
| --- | --- | --- |
| VersionSet | Array of [Version](/document/api/409/16778#Version) | 
数据库版本号信息列表

 |
| RequestId | String | 唯一请求 ID，由服务端生成，每次请求都会返回（若请求因其他原因未能抵达服务端，则该次请求不会获得 RequestId）。定位问题时需要提供该次请求的 RequestId。 |

## 4\. 示例

### 示例1 查询版本号列表

新购实例、升级实例版本号时，可通过此接口查询有效的数据库版本号列表

#### 输入示例

```
POST / HTTP/1.1
Host: postgres.tencentcloudapi.com
Content-Type: application/json
X-TC-Action: DescribeDBVersions
<公共请求参数>

{}
```

#### 输出示例

```json
{
    "Response": {
        "RequestId": "99fd1cde-d477-4cb4-8a05-12b62502e6fc",
        "VersionSet": [
            {
                "AvailableUpgradeTarget": [],
                "DBEngine": "mssql_compatible",
                "DBKernelVersion": "v14.3_r1.3",
                "DBMajorVersion": "14",
                "DBVersion": "14.3",
                "Status": "AVAILABLE",
                "SupportedFeatureNames": []
            },
            {
                "AvailableUpgradeTarget": [
                    "v14.3_r1.3"
                ],
                "DBEngine": "postgresql",
                "DBKernelVersion": "v14.2_r1.1",
                "DBMajorVersion": "14",
                "DBVersion": "14.2",
                "Status": "AVAILABLE",
                "SupportedFeatureNames": [
                    "TDE"
                ]
            },
            {
                "AvailableUpgradeTarget": [
                    "v14.3_r1.3",
                    "v14.2_r1.1"
                ],
                "DBEngine": "postgresql",
                "DBKernelVersion": "v14.2_r1.0",
                "DBMajorVersion": "14",
                "DBVersion": "14.2",
                "Status": "AVAILABLE",
                "SupportedFeatureNames": [
                    "TDE"
                ]
            }
        ]
    }
}
```

### 示例2 查询指定磁盘类型支持的版本号列表

新购实例、升级实例版本号时，可通过此接口查询指定磁盘类型下有效的数据库版本号列表

#### 输入示例

```
POST / HTTP/1.1
Host: postgres.tencentcloudapi.com
Content-Type: application/json
X-TC-Action: DescribeDBVersions
<公共请求参数>

{
    "StorageType": "CLOUD_PREMIUM"
}
```

#### 输出示例

```json
{
    "Response": {
        "VersionSet": [
            {
                "AvailableUpgradeTarget": [],
                "DBEngine": "postgresql",
                "DBKernelVersion": "v18.1_r1.4",
                "DBMajorVersion": "18",
                "DBVersion": "18.1",
                "Status": "AVAILABLE",
                "SupportedFeatureNames": []
            }
        ],
        "RequestId": "a6f68a99-e781-4017-84bb-a0ad975c1ef1"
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

-   Tencent Cloud SDK 3.0 for Python: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-python/-/blob/master/tencentcloud/postgres/v20170312/postgres_client.py), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-python/blob/master/tencentcloud/postgres/v20170312/postgres_client.py), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-python/blob/master/tencentcloud/postgres/v20170312/postgres_client.py)
-   Tencent Cloud SDK 3.0 for Java: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-java/-/blob/master/src/main/java/com/tencentcloudapi/postgres/v20170312/PostgresClient.java), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-java/blob/master/src/main/java/com/tencentcloudapi/postgres/v20170312/PostgresClient.java), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-java/blob/master/src/main/java/com/tencentcloudapi/postgres/v20170312/PostgresClient.java)
-   Tencent Cloud SDK 3.0 for PHP: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-php/-/blob/master/src/TencentCloud/Postgres/V20170312/PostgresClient.php), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-php/blob/master/src/TencentCloud/Postgres/V20170312/PostgresClient.php), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-php/blob/master/src/TencentCloud/Postgres/V20170312/PostgresClient.php)
-   Tencent Cloud SDK 3.0 for Go: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-go/-/blob/master/tencentcloud/postgres/v20170312/client.go), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-go/blob/master/tencentcloud/postgres/v20170312/client.go), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-go/blob/master/tencentcloud/postgres/v20170312/client.go)
-   Tencent Cloud SDK 3.0 for Node.js: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-nodejs/-/blob/master/src/services/postgres/v20170312/postgres_client.ts), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-nodejs/blob/master/src/services/postgres/v20170312/postgres_client.ts), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-nodejs/blob/master/src/services/postgres/v20170312/postgres_client.ts)
-   Tencent Cloud SDK 3.0 for.NET: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-dotnet/-/blob/master/TencentCloud/Postgres/V20170312/PostgresClient.cs), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-dotnet/blob/master/TencentCloud/Postgres/V20170312/PostgresClient.cs), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-dotnet/blob/master/TencentCloud/Postgres/V20170312/PostgresClient.cs)
-   Tencent Cloud SDK 3.0 for C++: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-cpp/-/blob/master/postgres/src/v20170312/PostgresClient.cpp), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-cpp/blob/master/postgres/src/v20170312/PostgresClient.cpp), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-cpp/blob/master/postgres/src/v20170312/PostgresClient.cpp)
-   Tencent Cloud SDK 3.0 for Ruby: [CNB](https://cnb.cool/tencent/cloud/api/sdk/tencentcloud-sdk-ruby/-/blob/master/tencentcloud-sdk-postgres/lib/v20170312/client.rb), [GitHub](https://github.com/TencentCloud/tencentcloud-sdk-ruby/blob/master/tencentcloud-sdk-postgres/lib/v20170312/client.rb), [Gitee](https://gitee.com/TencentCloud/tencentcloud-sdk-ruby/blob/master/tencentcloud-sdk-postgres/lib/v20170312/client.rb)

### 命令行工具

-   [Tencent Cloud CLI 3.0](https://cloud.tencent.com/document/product/440/6176)

## 6\. 错误码

以下仅列出了接口业务逻辑相关的错误码，其他错误码详见 [公共错误码](/document/api/409/30770#.E5.85.AC.E5.85.B1.E9.94.99.E8.AF.AF.E7.A0.81) 。

| 错误码 | 描述 |
| --- | --- |
| FailedOperation.CamSigAndAuthError | 鉴权失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.DatabaseAccessError | 管控元数据库访问失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.DatabaseAffectedError | 数据操作失败，请联系客服进行处理。 |
| InvalidParameter.ParameterCheckError | 参数检查失败。 |
| OperationDenied.CamDeniedError | 当前操作被限制。 |