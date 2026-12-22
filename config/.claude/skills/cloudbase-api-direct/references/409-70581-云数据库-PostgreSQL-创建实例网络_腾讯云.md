[API 中心](/document/api)

## 创建实例网络

最近更新时间：2026-07-10 02:36:25

-   微信扫一扫 
-   QQ
-   新浪微博
-   复制链接
    
    链接复制成功
    

_我的收藏_

## 1\. 接口描述

接口请求域名： postgres.tencentcloudapi.com 。

本接口（CreateDBInstanceNetworkAccess）用于创建实例网络。单个实例允许创建的网络配置最多为2套，最少为1套。

默认接口请求频率限制：100次/秒。

推荐使用 API Explorer

[点击调试](https://console.cloud.tencent.com/api/explorer?Product=postgres&Version=2017-03-12&Action=CreateDBInstanceNetworkAccess)

API Explorer 提供了在线调用、签名验证、SDK 代码生成和快速检索接口等能力。您可查看每次调用的请求内容和返回结果以及自动生成 SDK 调用示例。

## 2\. 输入参数

以下请求参数列表仅列出了接口请求参数和部分公共参数，完整公共参数列表见 [公共请求参数](/document/api/409/16764) 。

| 参数名称 | 必选 | 类型 | 描述 |
| --- | --- | --- | --- |
| Action | 是 | String | [公共参数](/document/api/409/16764) ，本接口取值：CreateDBInstanceNetworkAccess。 |
| Version | 是 | String | [公共参数](/document/api/409/16764) ，本接口取值：2017-03-12。 |
| Region | 是 | String | [公共参数](/document/api/409/16764) ，详见产品支持的 [地域列表](/document/api/409/16764#.E5.9C.B0.E5.9F.9F.E5.88.97.E8.A1.A8) 。 |
| DBInstanceId | 是 | String | 实例ID，形如：postgres-6bwgamo3。可通过 [DescribeDBInstances](https://cloud.tencent.com/document/api/409/16773) 接口获取  
示例值：postgres-6bwgamo3 |
| VpcId | 是 | String | 私有网络统一 ID。  
示例值：vpc-gaestjaf |
| SubnetId | 是 | String | 子网ID。  
示例值：subnet-4s9dejli |
| IsAssignVip | 是 | Boolean | 是否指定分配vip true-指定分配 false-自动分配。  
示例值：true |
| Vip | 否 | String | 目标VIP地址。当不指定该参数，且IsAssignVip为true时，默认自动分配Vip。  
示例值：10._._.\* |

## 3\. 输出参数

| 参数名称 | 类型 | 描述 |
| --- | --- | --- |
| FlowId | Integer | 流程ID，FlowId等同于TaskId  
示例值：26345 |
| TaskId | Integer | 任务ID  
示例值：26345 |
| RequestId | String | 唯一请求 ID，由服务端生成，每次请求都会返回（若请求因其他原因未能抵达服务端，则该次请求不会获得 RequestId）。定位问题时需要提供该次请求的 RequestId。 |

## 4\. 示例

### 示例1 创建实例网络

创建实例网络

#### 输入示例

```
POST / HTTP/1.1
Host: postgres.tencentcloudapi.com
Content-Type: application/json
X-TC-Action: CreateDBInstanceNetworkAccess
<公共请求参数>

{
    "SubnetId": "subnet-4s9dejli",
    "VpcId": "vpc-gaestjaf",
    "DBInstanceId": "postgres-6bwgamo3",
    "IsAssignVip": false
}
```

#### 输出示例

```json
{
    "Response": {
        "RequestId": "6ace8140-6b9e-4e81-a8ad-ef3f92b2aa90",
        "FlowId": 912,
        "TaskId": 912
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
| AuthFailure | CAM签名/鉴权错误。 |
| FailedOperation.CamSigAndAuthError | 鉴权失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.CreateBasicNetworkDeniedError | 不支持新增基础网络。 |
| FailedOperation.DatabaseAccessError | 管控元数据库访问失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.DatabaseAffectedError | 数据操作失败，请联系客服进行处理。 |
| FailedOperation.FailedOperationError | 操作失败，请稍后重试。 |
| FailedOperation.FlowCreateError | 创建流程失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.GetSubnetError | 获取VPC子网失败。 |
| FailedOperation.GetVpcInfoError | 获取VPC信息失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.NetworkNumLimitError | 不符合资源所拥有的网络数量要求。 |
| FailedOperation.QuerySpecError | 查询规格信息失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.ServerlessNotSupportedError | Serverless实例不支持此操作。 |
| FlowError | 流程创建失败。 |
| InternalError.InternalHttpServerError | 请求执行异常。 |
| InternalError.MarshalError | 后台数据解析失败，请联系客服进行处理。 |
| InvalidParameter.VpcNotFoundError | 未获取到VPC信息。 |
| InvalidParameterValue.InvalidParameterValueError | 参数值有误。 |
| OperationDenied.CamDeniedError | 当前操作被限制。 |
| OperationDenied.InstanceAccessDeniedError | 您没有权限操作当前资源。 |
| OperationDenied.InstanceIpv6NotSupportedError | 不支持ipv6。 |
| OperationDenied.InstanceStatusLimitOpError | 实例状态限制当前操作。 |
| ResourceNotFound.InstanceNotFoundError | 实例不存在。 |