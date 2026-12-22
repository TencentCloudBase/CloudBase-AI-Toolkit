[API 中心](/document/api)

## 创建只读实例

最近更新时间：2026-08-07 01:49:53

-   微信扫一扫 
-   QQ
-   新浪微博
-   复制链接
    
    链接复制成功
    

_我的收藏_

## 1\. 接口描述

接口请求域名： postgres.tencentcloudapi.com 。

本接口(CreateReadOnlyDBInstance)用于创建只读实例

默认接口请求频率限制：100次/秒。

推荐使用 API Explorer

[点击调试](https://console.cloud.tencent.com/api/explorer?Product=postgres&Version=2017-03-12&Action=CreateReadOnlyDBInstance)

API Explorer 提供了在线调用、签名验证、SDK 代码生成和快速检索接口等能力。您可查看每次调用的请求内容和返回结果以及自动生成 SDK 调用示例。

## 2\. 输入参数

以下请求参数列表仅列出了接口请求参数和部分公共参数，完整公共参数列表见 [公共请求参数](/document/api/409/16764) 。

| 参数名称 | 必选 | 类型 | 描述 |
| --- | --- | --- | --- |
| Action | 是 | String | [公共参数](/document/api/409/16764) ，本接口取值：CreateReadOnlyDBInstance。 |
| Version | 是 | String | [公共参数](/document/api/409/16764) ，本接口取值：2017-03-12。 |
| Region | 是 | String | [公共参数](/document/api/409/16764) ，详见产品支持的 [地域列表](/document/api/409/16764#.E5.9C.B0.E5.9F.9F.E5.88.97.E8.A1.A8) 。 |
| Zone | 是 | String | 
实例所属主可用区， 如：ap-guangzhou-3；  
可用区信息可以通过调用 [DescribeZones](https://cloud.tencent.com/document/api/409/16769) 接口的返回值中的Zone字段来获取。

  
示例值：ap-guangzhou-1 |
| MasterDBInstanceId | 是 | String | 

只读实例的主实例ID。可通过 [DescribeDBInstances](https://cloud.tencent.com/document/api/409/16773) 接口获取

  
示例值：postgres-efacxt00 |
| SpecCode | 是 | String | 

售卖规格码。该参数可以通过调用 [DescribeClasses](https://cloud.tencent.com/document/api/409/89019) 的返回值中的SpecCode字段来获取。

  
示例值：pg.it.large8 |
| Storage | 是 | Integer | 

实例硬盘容量大小，单位：GB。该参数的设置步长为10。

  
示例值：100 |
| InstanceCount | 是 | Integer | 

购买实例数量，取值范围：\[1-6\]。购买支持最大数量6个。

  
示例值：1 |
| Period | 是 | Integer | 

购买时长，单位：月。

-   预付费：支持1,2,3,4,5,6,7,8,9,10,11,12,24,36
-   后付费：只支持1
  
示例值：1 |
| VpcId | 否 | String | 

私有网络ID，形如vpc-xxxxxxxx（该参数当前必传）。有效的VpcId可通过登录控制台查询；也可以调用接口 [DescribeVpcEx](https://cloud.tencent.com/document/api/215/1372) ，从接口返回中的unVpcId字段获取。

  
示例值：vpc-e3t30r8t |
| SubnetId | 否 | String | 

私有网络子网ID，形如subnet-xxxxxxxx（该参数当前必传）。有效的私有网络子网ID可通过登录控制台查询；也可以调用接口 [DescribeSubnets](https://cloud.tencent.com/document/api/215/15784) ，从接口返回中的unSubnetId字段获取。

  
示例值：subnet-jd9cvu0o |
| InstanceChargeType | 否 | String | 

实例计费类型，目前支持：

-   PREPAID：预付费，即包年包月。
-   POSTPAID\_BY\_HOUR：后付费，即按量计费。
默认值：PREPAID。如果主实例为后付费，只读实例必须也为后付费。  
示例值：PREPAID |
| AutoVoucher | 否 | Integer | 

是否自动使用代金券：

-   0：否
-   1：是
默认值：0  
示例值：1 |
| VoucherIds.N | 否 | Array of String | 

代金券ID列表，目前仅支持指定一张代金券。

  
示例值：\[ "100" \] |
| AutoRenewFlag | 否 | Integer | 

续费标记：

-   0：手动续费
-   1：自动续费
默认值：0  
示例值：1 |
| ProjectId | 否 | Integer | 

项目ID。默认值为0，表示归属默认项目。

  
示例值：1457 |
| ActivityId | 否 | Integer | 

优惠活动ID

  
示例值：1364 |
| ReadOnlyGroupId | 否 | String | 

只读组ID。

  
示例值：pgrogrp-efacxt00 |
| TagList | 否 | [Tag](/document/api/409/16778#Tag) | 

实例需要绑定的Tag信息，默认为空；可以通过调用 [DescribeTags](https://cloud.tencent.com/document/api/651/35316) 返回值中的 Tags 字段来获取。

当前字段未完整支持多个tag形式，不推荐使用，建议使用新字段Tags

 |
| SecurityGroupIds.N | 否 | Array of String | 

实例所属安全组，该参数可以通过调用 [DescribeSecurityGroups](https://cloud.tencent.com/document/api/215/15808) 的返回值中的sgId字段来获取。若不指定该参数，则绑定默认安全组。

  
示例值：\["sg-95hf696p"\] |
| NeedSupportIpv6 | 否 | Integer | 

是否需要支持Ipv6：

-   0：否
-   1：是
默认值：0  
示例值：1 |
| Name | 否 | String | 

实例名。仅支持长度小于60的中文/英文/数字/"\_"/"-"

  
示例值：Name |
| DedicatedClusterId | 否 | String | 

专属集群ID

  
示例值：dedicatedCluster-gz |
| DeletionProtection | 否 | Boolean | 

实例是否开启删除保护: true-开启删除保护；false-关闭删除保护。

  
示例值：true |
| Tags.N | 否 | Array of [Tag](/document/api/409/16778#Tag) | 

实例需要绑定的Tag信息，默认为空；可以通过调用 [DescribeTags](https://cloud.tencent.com/document/api/651/35316) 返回值中的 Tags 字段来获取。

 |

## 3\. 输出参数

| 参数名称 | 类型 | 描述 |
| --- | --- | --- |
| DealNames | Array of String | 
订单号列表。每个实例对应一个订单号

  
示例值：\["20241205591002398481181"\] |
| BillId | String | 

冻结流水号

  
示例值：20241204591002395368561 |
| DBInstanceIdSet | Array of String | 

创建成功的实例ID集合，只在后付费情景下有返回值

  
示例值：\["pgro-kdkdkx68"\] |
| BillingParameters | String | 

入参有BillingParameters值时，出参才有值，值为商品下单的参数。

  
示例值：andy |
| RequestId | String | 唯一请求 ID，由服务端生成，每次请求都会返回（若请求因其他原因未能抵达服务端，则该次请求不会获得 RequestId）。定位问题时需要提供该次请求的 RequestId。 |

## 4\. 示例

### 示例1 创建只读实例

创建只读实例，指定主实例为postgres-abcdef，实际发起创建

#### 输入示例

```
POST / HTTP/1.1
Host: postgres.tencentcloudapi.com
Content-Type: application/json
X-TC-Action: CreateReadOnlyDBInstance
<公共请求参数>

{
    "DBVersion": "12.22",
    "InstanceChargeType": "POSTPAID_BY_HOUR",
    "InstanceCount": 1,
    "MasterDBInstanceId": "postgres-abcdef",
    "Period": 1,
    "ProjectId": 1,
    "ReadOnlyGroupId": "",
    "SecurityGroupIds": [
        "sg-iwnfp51z"
    ],
    "SpecCode": "pg.it.small2",
    "Storage": 100,
    "SubnetId": "subnet-1i9huswn",
    "VpcId": "vpc-8btfafeo",
    "Zone": "ap-beijing-4"
}
```

#### 输出示例

```json
{
    "Response": {
        "BillId": "2701077795",
        "DBInstanceIdSet": [],
        "DealNames": [
            "20251009929109544409421"
        ],
        "RequestId": "f3b13348-be76-4631-8d2f-0c8da1e07958"
    }
}
```

### 示例2 创建只读实例，使用校验模式

创建只读实例，指定主实例为postgres-abcdef，只校验不实际发起创建

#### 输入示例

```
POST / HTTP/1.1
Host: postgres.tencentcloudapi.com
Content-Type: application/json
X-TC-Action: CreateReadOnlyDBInstance
<公共请求参数>

{
    "DBVersion": "12.22",
    "InstanceChargeType": "POSTPAID_BY_HOUR",
    "InstanceCount": 1,
    "MasterDBInstanceId": "postgres-abcdef",
    "Period": 1,
    "ProjectId": 1,
    "ReadOnlyGroupId": "",
    "SecurityGroupIds": [
        "sg-iwnfp51z"
    ],
    "SpecCode": "pg.it.small2",
    "Storage": 100,
    "SubnetId": "subnet-1i9huswn",
    "VpcId": "vpc-8btfafeo",
    "Zone": "ap-beijing-4"
}
```

#### 输出示例

```json
{
    "Response": {
        "BillId": "",
        "DBInstanceIdSet": [],
        "DealNames": [],
        "RequestId": "e0726ee5-3f5f-414c-9976-17e94dd0023e"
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
| FailedOperation.AllocateQuotasError | 申请资源标签的配额失败。 |
| FailedOperation.CamAuthFailed | CAM鉴权失败。 |
| FailedOperation.CamSigAndAuthError | 鉴权失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.CdbCgwConnectError | 获取项目信息失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.CreateBasicNetworkDeniedError | 不支持新增基础网络。 |
| FailedOperation.CreateOrderFailed | 创建续费订单失败。 |
| FailedOperation.DatabaseAccessError | 管控元数据库访问失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.DatabaseAffectedError | 数据操作失败，请联系客服进行处理。 |
| FailedOperation.FailedOperationError | 操作失败，请稍后重试。 |
| FailedOperation.GetSubnetError | 获取VPC子网失败。 |
| FailedOperation.GetVpcInfoError | 获取VPC信息失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.InvalidTradeOperate | 计费相关错误，不允许对当前实例进行对应的新购/续费/配置变更操作。 |
| FailedOperation.PayOrderFailed | 支付订单失败。 |
| FailedOperation.PreCheckError | 操作预检查失败。 |
| FailedOperation.QueryPriceFailed | 查询价格失败。 |
| FailedOperation.QuerySpecError | 查询规格信息失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.QueryVpcFailed | 查询VPC失败。 |
| FailedOperation.QueryVpcFalied | 获取VPC详情失败。 |
| FailedOperation.ROGroupNotFoundError | 只读组不存在。 |
| FailedOperation.ROGroupNumExceedError | 只读组数量已经达到上限值。 |
| FailedOperation.ServiceAccessError | 访问内部服务失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| FailedOperation.StorageMemoryCheckError | 实例升配时，存储或内存需要高于原实例规格。 |
| FailedOperation.TradeCreateError | 请求计费平台创建订单失败。 |
| FailedOperation.TradePayOrdersError | 请求支付订单失败。 |
| FailedOperation.WhitelistConnectError | 查询白名单失败，请稍后重试。如果持续不成功，请联系客服进行处理。 |
| InternalError.CgwError | CGW相关错误。 |
| InternalError.CnsError | 基础网络相关错误。 |
| InternalError.DBError | 后台DB执行错误。 |
| InternalError.DfwError | DFW相关错误。 |
| InternalError.FlowError | 流程创建失败。 |
| InternalError.InternalHttpServerError | 请求执行异常。 |
| InternalError.JsonParseError | Json数据解析失败，请联系客服进行处理。 |
| InternalError.SystemError | 系统错误。出现这种错误时，请联系客服支持。 |
| InternalError.UnknownError | 其他未知错误。出现这种错误时，请联系客服支持。 |
| InternalError.VpcError | VPC相关错误。 |
| InvalidParameter | 参数错误。 |
| InvalidParameter.ParameterCheckError | 参数检查失败。 |
| InvalidParameter.TradeAccessDeniedError | pid错误。 |
| InvalidParameter.VpcNotFoundError | 未获取到VPC信息。 |
| InvalidParameterValue.AccountExist | 当前账号已存在。 |
| InvalidParameterValue.BadSpec | 当前实例所要扩容的规格目前不售卖。 |
| InvalidParameterValue.DataConvertError | 数据格式转换失败，请联系客服处理。 |
| InvalidParameterValue.IllegalInstanceChargeType | 计费模式错误。 |
| InvalidParameterValue.IllegalProjectId | 非法ProjectId。 |
| InvalidParameterValue.IllegalRegion | 非法的Region参数。 |
| InvalidParameterValue.IllegalZone | 非法的Zone参数。 |
| InvalidParameterValue.InterfaceNameNotFound | ACTION输入错误。 |
| InvalidParameterValue.InvalidAccountFormat | 账号格式不正确。 |
| InvalidParameterValue.InvalidAccountName | 当前账号名称不允许是保留字符。 |
| InvalidParameterValue.InvalidCharset | 数据库字符集错误，当前只支持UTF8、LATIN1。 |
| InvalidParameterValue.InvalidInstanceNum | 购买实例数超过限制。 |
| InvalidParameterValue.InvalidOrderNum | 计费相关错误，订单类型ID无效。 |
| InvalidParameterValue.InvalidParameterValueError | 参数值有误。 |
| InvalidParameterValue.InvalidPasswordFormat | 密码格式不正确。 |
| InvalidParameterValue.InvalidPid | PID参数输入错误。 |
| InvalidParameterValue.ParameterCharacterError | 参数无效，只允许英文字母、数字、下划线、中划线，以及全体汉字。 |
| InvalidParameterValue.ParameterHandleError | 参数处理失败，请检参数值设置是否有效。 |
| InvalidParameterValue.ParameterLengthLimitError | 参数长度超过限制。 |
| InvalidParameterValue.RegionNotSupported | 不支持当前地域。 |
| InvalidParameterValue.StructParseFailed | 解析参数出错。 |
| InvalidPid | PID参数输入错误。 |
| OperationDenied.CamDeniedError | 当前操作被限制。 |
| OperationDenied.InstanceStatusLimitError | 实例当前状态限制本次操作。 |
| OperationDenied.InstanceStatusLimitOpError | 实例状态限制当前操作。 |
| OperationDenied.InsufficientBalanceError | 账号余额不足。 |
| OperationDenied.PayModeError | 不支持的付费类型。 |
| OperationDenied.ROGroupStatusError | 只读组状态限制当前操作。 |
| OperationDenied.RoInstanceCountExeedError | 只读节点总数不能超过上限值。 |
| OperationDenied.TradePermissionError | 无支付权限，开通失败。 |
| OperationDenied.UserNotAuthenticatedError | 用户未进行实名认证，请先进行实名认证才可购买。 |
| OperationDenied.VpcDeniedError | 您没有权限操作该VPC网络。 |
| ResourceInsufficient.ResourceNotEnough | 当前地域购买此规格的实例没有足够的资源。 |
| ResourceNotFound.InstanceNotFoundError | 实例不存在。 |
| ResourceUnavailable.InvalidInstanceStatus | 实例状态错误。 |
| ResourceUnavailable.ResourceNoPermission | 没有该VPC网络权限。 |
| ResourceUnavailable.VpcResourceNotFound | 没有找到实例所属VPC信息。 |
| UnauthorizedOperation.UserHasNoRealnameAuthentication | 用户未进行实名认证。 |
| UnknownError | 其他未知错误。出现这种错误时，请联系客服支持。 |