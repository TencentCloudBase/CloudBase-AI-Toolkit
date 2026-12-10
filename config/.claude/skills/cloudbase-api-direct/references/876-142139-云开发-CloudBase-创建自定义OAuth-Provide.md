[API 中心](/document/api)

## 创建自定义OAuth Provider

最近更新时间：2026-12-10 02:47:06

-   微信扫一扫 
-   QQ
-   新浪微博
-   复制链接
    
    链接复制成功
    

_我的收藏_

## 1\. 接口描述

接口请求域名： tcb.tencentcloudapi.com 。

[身份认证v4](https://docs.cloudbase.net/authentication-v4/introduce) -创建自定义OAuth2/OIDC Provider(需先打开CustomOauthEnabled)。  
注：微信小程序、微信公众号、微信开放平台、钉钉和飞书的身份源使用AuthV3版本的 [添加第三方身份源](https://cloud.tencent.com/document/api/876/129357) 接口来创建。

默认接口请求频率限制：20次/秒。

推荐使用 API Explorer

[点击调试](https://console.cloud.tencent.com/api/explorer?Product=tcb&Version=2018-06-08&Action=CreateCustomAuthProvider)

API Explorer 提供了在线调用、签名验证、SDK 代码生成和快速检索接口等能力。您可查看每次调用的请求内容和返回结果以及自动生成 SDK 调用示例。

## 2\. 输入参数

以下请求参数列表仅列出了接口请求参数和部分公共参数，完整公共参数列表见 [公共请求参数](/document/api/876/34812) 。

| 参数名称 | 必选 | 类型 | 描述 |
| --- | --- | --- | --- |
| Action | 是 | String | [公共参数](/document/api/876/34812) ，本接口取值：CreateCustomAuthProvider。 |
| Version | 是 | String | [公共参数](/document/api/876/34812) ，本接口取值：2018-06-08。 |
| Region | 是 | String | [公共参数](/document/api/876/34812) ，详见产品支持的 [地域列表](/document/api/876/34812#.E5.9C.B0.E5.9F.9F.E5.88.97.E8.A1.A8) 。 |
| EnvId | 是 | String | 
环境id

  
示例值： **test002- **\*\***** z449d42a4 |
| ProviderType | 是 | String | 

身份源类型，创建后不可改。最大 256 字符。

枚举值：

-   oauth2： oauth2类型
-   oidc： oidc类型
-   saml： saml类型
-   cas： cas类型

  
示例值：oauth2 |
| Identifier | 是 | String | 

Provider标识，oautha2或者oidc类型必须以custom:开头。最大 128 字符。  
SAML 创建时建议始终传 Identifier，如果不传，删除SAML类型只能拿 Id（UUID）去删，如果SAMLIdentifier这样响应有、回传可删，形成闭环。

  
示例值：custom:yunapi-1604 |
| Name | 否 | String | 

展示名。最大 128 字符。

  
示例值：YunAPI OAuth2 Provider |
| ClientId | 否 | String | 

OAuth client id

  
示例值：yunapi-client-id |
| ClientSecret | 否 | String | 

OAuth client secret(明文传入，服务端加密落库；响应中永不出现)。最大 512 字符。

  
示例值：yunapi-client-secret-plain |
| AcceptableClientIds.N | 否 | Array of String | 

OIDC多audience。最多支持 100 个。

  
示例值：\["oauth2-client-id"\] |
| Scopes.N | 否 | Array of String | 

请求scope

  
示例值：\["openid"\] |
| AttributeMapping | 否 | String | 

用户属性映射规则。因云API不支持对象类型，此处传 JSON 字符串，如 {"email":"$.email"}

  
示例值：{"email":"$.email","name":"$.name","avatar\_url":"$.picture"} |
| CustomClaimsAllowList.N | 否 | Array of String | 

把指定 claim 透传进 JWT 的 custom\_claims，供 RLS 策略使用

  
示例值：\["groups"\] |
| AuthorizationParams | 否 | String | 

额外授权查询参数。因云API不支持对象类型，此处传 JSON 字符串，如 {"prompt":"consent"}

  
示例值：{"prompt":"consent","access\_type":"offline"} |
| Enabled | 否 | Boolean | 

启停开关

  
示例值：true |
| EmailOptional | 否 | Boolean | 

允许不返回email

  
示例值：true |
| Issuer | 否 | String | 

OIDC Issuer(仅oidc)。最大 512 字符。

  
示例值：https://idp.corp.com |
| DiscoveryUrl | 否 | String | 

OIDC Discovery URL(仅oidc)。最大 1024 字符。

  
示例值：https://idp.corp.com/.well-known/openid-configuration |
| SkipNonceCheck | 否 | Boolean | 

跳过nonce校验(仅oidc)

  
示例值：true |
| AuthorizationUrl | 否 | String | 

授权端点(仅oauth2)。最大 1024 字符。

  
示例值：https://example.com/oauth/authorize |
| TokenUrl | 否 | String | 

Token端点(仅oauth2)

  
示例值：https://example.com/oauth/token |
| UserInfoUrl | 否 | String | 

用户信息查询端点

  
示例值：https://example.com/oauth/userinfo |
| JwksUri | 否 | String | 

JWKS URI(仅oauth2)。最大 1024 字符。

  
示例值：https://example.com/oauth/jwks |
| MetadataXml | 否 | String | 

IdP 在内网/无发布地址，管理员从 IdP 控制台导出 XML 粘贴

  
示例值：<md:entitydescriptor...< md:entitydescriptor=""> |
| MetadataUrl | 否 | String | 

IdP 有公网可达的元数据发布地址（Okta、Entra ID、Keycloak 都有），证书轮换时无需人工更新

  
示例值：https://idp.corp.example.com/saml/metadata.xml |
| NameIdFormat | 否 | String | 

控制 SP 发起认证请求时 AuthnRequest.NameIDPolicy.Format 的值，即「要求 IdP 用什么形式标识用户」。影响登录后拿到的用户 ID 形态。

枚举值：

-   不传： 用户ID以SP 元数据声明 persistent，大多数 IdP，可以获取到稳定不透明 ID（如 UUID）。
-   urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress： 用户 ID 即邮箱（会转小写，同时回填 email），IdP 用邮箱做主体，或你希望 SAML 用户与邮箱账户打通。
-   urn:oasis:names:tc:SAML:2.0:nameid-format:persistent： 显式要求持久 ID，某些 IdP 要求显式声明。
-   urn:oasis:names:tc:SAML:2.0:nameid-format:transient： 每次断言都变的临时 ID，基本别用：无法识别同一用户（代码注释明确说它不能用于标识用户）。
-   urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified： SP不指定，由 IdP 决定，IdP 不接受任何 format 要求时的兜底。

  
示例值：urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress |
| NameAttribute | 否 | String | 

可选，CAS 专属，ProviderType=cas 时生效。CAS IdP serviceValidate 响应中用户名属性的取值键，即从认证成功报文里提取用户唯一标识的字段名。未配置时数据面按 “user”取值。支持点路径下钻嵌套结构，如 attributes.uid

默认值：user

  
示例值：user |

## 3\. 输出参数

| 参数名称 | 类型 | 描述 |
| --- | --- | --- |
| Provider | [CustomAuthProvider](/document/api/876/34822#CustomAuthProvider) | 
创建后的Provider

 |
| RequestId | String | 唯一请求 ID，由服务端生成，每次请求都会返回（若请求因其他原因未能抵达服务端，则该次请求不会获得 RequestId）。定位问题时需要提供该次请求的 RequestId。 |

## 4\. 示例

### 示例1 创建自定义Provider

创建自定义Provider

#### 输入示例

```
POST / HTTP/1.1
Host: tcb.tencentcloudapi.com
Content-Type: application/json
X-TC-Action: CreateCustomAuthProvider
<公共请求参数>

{
    "EnvId": "**test002-********z449d42a4",
    "ProviderType": "oauth2",
    "Identifier": "custom:yunapi-1604",
    "Name": "YunAPI OAuth2 Provider",
    "ClientId": "yunapi-client-id",
    "ClientSecret": "yunapi-client-secret-plain",
    "Scopes": [
        "openid"
    ],
    "Enabled": true,
    "AuthorizationUrl": "https://example.com/oauth/authorize",
    "TokenUrl": "https://example.com/oauth/token",
    "UserInfoUrl": "https://example.com/oauth/userinfo"
}
```

#### 输出示例

```json
{
    "Response": {
        "Provider": {
            "AcceptableClientIds": [],
            "AttributeMapping": "**",
            "AuthorizationParams": "**",
            "AuthorizationUrl": "https://example.com/oauth/authorize",
            "ClientId": "yunapi-client-id",
            "CreatedAt": "2026-08-27T08:04:32Z",
            "EmailOptional": false,
            "Enabled": true,
            "Id": "f3d4065f-197e-4e12-b5e5-44863b8a0b66",
            "Identifier": "custom:yunapi-1604",
            "Name": "YunAPI OAuth2 Provider",
            "ProviderType": "oauth2",
            "Scopes": [
                "openid"
            ],
            "SkipNonceCheck": false,
            "TokenUrl": "https://example.com/oauth/token",
            "UpdatedAt": "2026-08-27T08:04:32Z",
            "UserInfoUrl": "https://example.com/oauth/userinfo"
        },
        "RequestId": "9c07e394-b07a-4c90-9dc4-223eedc1876b"
    }
}
```

### 示例2 创建自定义SAML身份源

创建SAML类型的自定义provider

#### 输入示例

```
POST / HTTP/1.1
Host: tcb.tencentcloudapi.com
Content-Type: application/json
X-TC-Action: CreateCustomAuthProvider
<公共请求参数>

{
    "EnvId": "env-test123",
    "ProviderType": "saml",
    "Identifier": "AuthingSaml",
    "AttributeMapping": "{\"email\":\"email\",\"name\":\"name\"}",
    "Enabled": true,
    "MetadataXml": "<md:EntityDescriptor...</md:EntityDescriptor>"
}
```

#### 输出示例

```json
{
    "Response": {
        "Provider": {
            "CreatedAt": "2026-10-21T12:29:04Z",
            "Enabled": false,
            "Id": "9a135019-e621-4e57-88d2-8122e220beac",
            "Identifier": "AuthingSaml",
            "Saml": {
                "AttributeMapping": "",
                "EntityId": "https://xxx.authing.cn",
                "MetadataXml": "<md:EntityDescriptor ....../md:EntityDescriptor>"
            },
            "UpdatedAt": "2026-10-21T12:29:04Z"
        },
        "RequestId": "7e81b2fe-3e1c-4c78-9d09-36b6c25e0ec1"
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
| AuthFailure | CAM签名/鉴权错误。 |
| FailedOperation | 操作失败。 |
| FailedOperation.PackageUnsupported | 套餐包不支持 |
| InvalidParameter | 参数格式或类型错误，如 Uin、EnvId、Domain 缺失或非法。 |
| InvalidParameterValue | 参数取值错误。 |
| MissingParameter | 缺少参数错误。 |
| OperationDenied | 操作被拒绝。 |
| OperationDenied.CustomProviderQuotaExceeded | OperationDenied.CustomProviderQuotaExceeded |
| </md:entitydescriptor...<> |  |