[API 中心](/document/api)

## 查询实例列表

最近更新时间：2025-10-24 02:20:29

-   微信扫一扫 
-   QQ
-   新浪微博
-   复制链接
    
    链接复制成功
    

_我的收藏_

## 1\. 接口描述

接口请求域名： postgres.tencentcloudapi.com 。

本接口 (DescribeDBInstances) 用于查询一个或多个实例的详细信息。

默认接口请求频率限制：1000次/秒。

推荐使用 API Explorer

[点击调试](https://console.cloud.tencent.com/api/explorer?Product=postgres&Version=2017-03-12&Action=DescribeDBInstances)

API Explorer 提供了在线调用、签名验证、SDK 代码生成和快速检索接口等能力。您可查看每次调用的请求内容和返回结果以及自动生成 SDK 调用示例。

## 2\. 输入参数

以下请求参数列表仅列出了接口请求参数和部分公共参数，完整公共参数列表见 [公共请求参数](/document/api/409/16764) 。

| 参数名称 | 必选 | 类型 | 描述 |
| --- | --- | --- | --- |
| Action | 是 | String | [公共参数](/document/api/409/16764) ，本接口取值：DescribeDBInstances。 |
| Version | 是 | String | [公共参数](/document/api/409/16764) ，本接口取值：2017-03-12。 |
| Region | 是 | String | [公共参数](/document/api/409/16764) ，详见产品支持的 [地域列表](/document/api/409/16764#.E5.9C.B0.E5.9F.9F.E5.88.97.E8.A1.A8) 。 |
| Filters.N | 否 | Array of [Filter](/document/api/409/16778#Filter) | 按照一个或者多个过滤条件进行查询，目前支持的过滤条件有：  
db-instance-id：按照实例ID过滤，类型为string  
db-instance-name：按照实例名过滤，支持模糊匹配，类型为string  
db-project-id：按照项目ID过滤，类型为integer  
db-pay-mode：按照实例付费模式过滤，prepaid - 预付费；postpaid - 后付费。类型为string  
db-tag-key：按照标签键过滤，类型为string  
db-private-ip： 按照实例私有网络IP过滤，类型为string  
db-public-address： 按照实例外网地址过滤，类型为string  
db-dedicated-cluster-id: 按照私有集群Id过滤，类型为string |
| Limit | 否 | Integer | 每页显示数量，取值范围为0-100，传入0时，取默认配置。默认为返回10条。  
示例值：10 |
| Offset | 否 | Integer | 数据偏移量，从0开始。  
示例值：0 |
| OrderBy | 否 | String | 排序指标，如实例名、创建时间等，支持DBInstanceId,CreateTime,Name,EndTime。默认值：CreateTime。  
示例值：CreateTime |
| OrderByType | 否 | String | 排序方式，包括升序：asc、降序：desc。默认值：asc。  
示例值：desc |

## 3\. 输出参数

| 参数名称 | 类型 | 描述 |
| --- | --- | --- |
| TotalCount | Integer | 查询到的实例数量。  
示例值：1 |
| DBInstanceSet | Array of [DBInstance](/document/api/409/16778#DBInstance) | 实例详细信息集合。 |
| RequestId | String | 唯一请求 ID，由服务端生成，每次请求都会返回（若请求因其他原因未能抵达服务端，则该次请求不会获得 RequestId）。定位问题时需要提供该次请求的 RequestId。 |

## 4\. 示例

### 示例1 查询所有实例列表

按指定分页查询实例列表

#### 输入示例

```
POST / HTTP/1.1
Host: postgres.tencentcloudapi.com
Content-Type: application/json
X-TC-Action: DescribeDBInstances
<公共请求参数>

{
    "Limit": 10,
    "Offset": 0
}
```

#### 输出示例

```json
{
    "Response": {
        "DBInstanceSet": [
            {
                "AppId": 2512400000,
                "AutoRenew": 0,
                "CreateTime": "2024-09-01 16:00:45",
                "DBCharset": "UTF8",
                "DBEngine": "postgresql",
                "DBEngineConfig": "",
                "DBInstanceClass": "pg.it.small2",
                "DBInstanceCpu": 1,
                "DBInstanceId": "postgres-dnlizio3",
                "DBInstanceMemory": 2,
                "DBInstanceName": "Unnamed",
                "DBInstanceNetInfo": [
                    {
                        "Address": "",
                        "Ip": "10.*.*.*",
                        "NetType": "private",
                        "Port": 5432,
                        "ProtocolType": "postgresql",
                        "Status": "opened",
                        "SubnetId": "subnet-b23o6b22",
                        "VpcId": "vpc-49ab5lb9"
                    },
                    {
                        "Address": "",
                        "Ip": "",
                        "NetType": "public",
                        "Port": 0,
                        "ProtocolType": "",
                        "Status": "initing",
                        "SubnetId": "",
                        "VpcId": ""
                    }
                ],
                "DBInstanceStatus": "running",
                "DBInstanceStorage": 100,
                "DBInstanceType": "primary",
                "DBInstanceVersion": "standard",
                "DBKernelVersion": "v16.2_r1.5",
                "DBMajorVersion": "16",
                "DBNodeSet": [
                    {
                        "DedicatedClusterId": "",
                        "Role": "Primary",
                        "Zone": "ap-guangzhou-7"
                    },
                    {
                        "DedicatedClusterId": "",
                        "Role": "Standby",
                        "Zone": "ap-guangzhou-7"
                    }
                ],
                "DBVersion": "16.2",
                "ExpireTime": "0000-00-00 00:00:00",
                "IsSupportTDE": 0,
                "IsolatedTime": "0000-00-00 00:00:00",
                "MasterDBInstanceId": "",
                "NetworkAccessList": null,
                "OfflineTime": "0001-01-04 00:00:00",
                "PayType": "postpaid",
                "ProjectId": 0,
                "ReadOnlyInstanceNum": 0,
                "Region": "ap-guangzhou",
                "StatusInReadonlyGroup": "",
                "SubnetId": "subnet-b23o6b22",
                "SupportIpv6": 0,
                "TagList": [],
                "Type": "",
                "Uid": 421842,
                "UpdateTime": "2024-09-29 10:10:57",
                "VpcId": "vpc-49ab5lb9",
                "Zone": "ap-guangzhou-7"
            }
        ],
        "RequestId": "9e87cd50-5daf-44bf-8f67-3d3f017a87e7",
        "TotalCount": 1
    }
}
```

### 示例2 根据实例ID查询实例信息

例如：查询实例ID为postgres-xxxxx的实例信息

#### 输入示例

```
POST / HTTP/1.1
Host: postgres.tencentcloudapi.com
Content-Type: application/json
X-TC-Action: DescribeDBInstances
<公共请求参数>

{
    "Limit": 10,
    "Filters": [
        {
            "Values": [
                "postgres-dnlizio3"
            ],
            "Name": "db-instance-id"
        }
    ],
    "Offset": 0
}
```

#### 输出示例

```json
{
    "Response": {
        "DBInstanceSet": [
            {
                "AppId": 2512400000,
                "AutoRenew": 0,
                "CreateTime": "2024-09-01 16:00:45",
                "DBCharset": "UTF8",
                "DBEngine": "postgresql",
                "DBEngineConfig": "",
                "DBInstanceClass": "pg.it.small2",
                "DBInstanceCpu": 1,
                "DBInstanceId": "postgres-dnlizio3",
                "DBInstanceMemory": 2,
                "DBInstanceName": "Unnamed",
                "DBInstanceNetInfo": [
                    {
                        "Address": "",
                        "Ip": "10.*.*.*",
                        "NetType": "private",
                        "Port": 5432,
                        "ProtocolType": "postgresql",
                        "Status": "opened",
                        "SubnetId": "subnet-b23o6b22",
                        "VpcId": "vpc-49ab5lb9"
                    },
                    {
                        "Address": "",
                        "Ip": "",
                        "NetType": "public",
                        "Port": 0,
                        "ProtocolType": "",
                        "Status": "initing",
                        "SubnetId": "",
                        "VpcId": ""
                    }
                ],
                "DBInstanceStatus": "running",
                "DBInstanceStorage": 100,
                "DBInstanceType": "primary",
                "DBInstanceVersion": "standard",
                "DBKernelVersion": "v16.2_r1.5",
                "DBMajorVersion": "16",
                "DBNodeSet": [
                    {
                        "DedicatedClusterId": "",
                        "Role": "Primary",
                        "Zone": "ap-guangzhou-7"
                    },
                    {
                        "DedicatedClusterId": "",
                        "Role": "Standby",
                        "Zone": "ap-guangzhou-7"
                    }
                ],
                "DBVersion": "16.2",
                "ExpireTime": "0000-00-00 00:00:00",
                "IsSupportTDE": 0,
                "IsolatedTime": "0000-00-00 00:00:00",
                "MasterDBInstanceId": "",
                "NetworkAccessList": null,
                "OfflineTime": "0001-01-04 00:00:00",
                "PayType": "postpaid",
                "ProjectId": 0,
                "ReadOnlyInstanceNum": 0,
                "Region": "ap-guangzhou",
                "StatusInReadonlyGroup": "",
                "SubnetId": "subnet-b23o6b22",
                "SupportIpv6": 0,
                "TagList": [],
                "Type": "",
                "Uid": 421842,
                "UpdateTime": "2024-09-29 10:10:57",
                "VpcId": "vpc-49ab5lb9",
                "Zone": "ap-guangzhou-7"
            }
        ],
        "RequestId": "9e87cd50-5daf-44bf-8f67-3d3f017a87e7",
        "TotalCount": 1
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
| AuthFailure.UnauthorizedOperation | 鉴权失败。 |
| FailedOperation.CamCheckResourceError | 获取权限失败，请稍后重试。如果持续不成功，请联系客服进行处理。。 |
| FailedOperation.CamCheckResourceFailed | CAM资源检查失败。 |
| FailedOperation.CamSigAndAuthError | 鉴权失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.DatabaseAccessError | 管控元数据库访问失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.DatabaseAffectedError | 数据操作失败，请联系客服进行处理。 |
| FailedOperation.FailedOperationError | 操作失败，请稍后重试。 |
| FailedOperation.LimitOperation | 实例被限制操作。 |
| FailedOperation.OssAccessError | 访问管控服务失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| InternalError.DBError | 后台DB执行错误。 |
| InternalError.InternalHttpServerError | 请求执行异常。 |
| InternalError.SystemError | 系统错误。出现这种错误时，请联系客服支持。 |
| InternalError.TransactioBeginError | 开启事务失败。 |
| InternalError.UnknownError | 其他未知错误。出现这种错误时，请联系客服支持。 |
| InvalidParameter | 参数错误。 |
| InvalidParameterValue.DataConvertError | 数据格式转换失败，请联系客服处理。 |
| InvalidParameterValue.IllegalRegion | 非法的Region参数。 |
| InvalidParameterValue.InstanceNotExist | 当前实例不存在。 |
| InvalidParameterValue.InvalidParameterValueError | 参数值有误。 |
| InvalidParameterValue.InvalidRegionIdError | 无效地域。 |
| InvalidParameterValue.ParameterHandleError | 参数处理失败，请检参数值设置是否有效。 |
| InvalidParameterValue.RegionNotSupported | 不支持当前地域。 |
| InvalidParameterValue.StructParseFailed | 解析参数出错。 |
| OperationDenied.CamDeniedError | 当前操作被限制。 |
| ResourceNotFound.InstanceNotFoundError | 实例不存在。 |
| ResourceUnavailable.InvalidInstanceStatus | 实例状态错误。 |
| UnsupportedOperation | 操作不支持。 |