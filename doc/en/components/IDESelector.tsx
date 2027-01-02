import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import { useBaseUrlUtils } from '@docusaurus/useBaseUrl';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import styles from './IDESelector.module.css';
import { reportEvent } from './analytics';
import {
  buildConfigForMode,
  buildCursorInstallUrl,
  buildTraeInstallUrl,
  buildVSCodeInstallUrl,
  buildWorkBuddyTaskUrl,
  SITES,
  SITE_IDS,
  type ChannelType,
  type ConnectionMode,
  type SiteId,
} from './connectionMatrix';
import { getRandomPrompt } from './promptsData';
import {
  WORKBUDDY_FEATURED_EXPERT,
  WORKBUDDY_GUIDE_URL,
  type WorkBuddyExpertChannel,
} from './workbuddyExperts';

interface IDE {
  id: string;
  name: string;
  platform: string;
  configPath: string;
  configExample: string;
  iconSlug?: string;
  iconUrl?: string;
  docUrl?: string;
  oneClickInstallUrl?: string;
  supportsProjectMCP?: boolean;
  cliCommand?: string;
  cliConfigExample?: string;
  alternativeConfig?: string;
  installCommand?: string;
  /** 英文站上显示的客户端名。缺省用 name。 */
  nameEn?: string;
  /** 英文站上显示的平台说明。缺省用 platform；这个字段只参与搜索匹配。 */
  platformEn?: string;
  /** 英文站上显示的配置路径。缺省用 configPath。 */
  configPathEn?: string;
  /** 英文站上显示的备选配置说明。缺省用 alternativeConfig。 */
  alternativeConfigEn?: string;
  /**
   * 安装说明。写成函数时按上下文取内容 —— 只有 WorkBuddy 那条同时依赖推广渠道
   * （渠道标签创建时绑定，文档站 / 博客各一套，交叉用会让推广归因失真）。
   */
  installCommandDocs?: string | ((ctx: InstallDocsContext) => string);
  /** 英文站上显示的安装说明。缺省用 installCommandDocs。 */
  installCommandDocsEn?: string;
  /** builtin 通道的自定义说明，覆盖默认的 builtinNote 文案。 */
  builtinNote?: string;
  builtinNoteEn?: string;
  useCommandInsteadOfConfig?: boolean;
  /** 该客户端是否出「远端 / 本地」与站点开关。`builtin` 通道不出——那些客户端走自有市场，用户选了也不生效。 */
  showModeSwitch?: boolean;
}

/** installCommandDocs 里允许写 `[文案](链接)`：这段文本不走 markdown 解析，所以在这里把链接挑出来渲染成 <a>。 */
function renderInlineLinks(
  text: string,
  resolveHref: (href: string) => string
): React.ReactNode {
  const parts = text.split(/\[([^\]]+)\]\(([^)]+)\)/g);
  if (parts.length === 1) {
    return text;
  }
  const nodes: React.ReactNode[] = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    if (parts[i]) {
      nodes.push(parts[i]);
    }
    const href = resolveHref(parts[i + 2]);
    nodes.push(
      <a
        key={`inline-link-${i}`}
        href={href}
        {...(/^https?:\/\//.test(href) ? { target: '_blank', rel: 'noreferrer' } : {})}
      >
        {parts[i + 1]}
      </a>
    );
  }
  const tail = parts[parts.length - 1];
  if (tail) {
    nodes.push(tail);
  }
  return nodes;
}

/** 每条安装说明能拿到的东西：推广渠道 + 当前是不是英文站。 */
interface InstallDocsContext {
  channel: WorkBuddyExpertChannel;
  isEnglish: boolean;
}

/** WorkBuddy 的安装说明：中英各一份，专家入口按渠道取链接。 */
function ZH_WORKBUDDY_INSTALL_DOCS(channel: WorkBuddyExpertChannel): string {
  return (
    '**使用内置连接器**\n\n1. 在 WorkBuddy 对话界面中，点击输入框左下角的 **连接器** 按钮\n2. 在弹窗中找到 **腾讯云 CloudBase**，点击进入详情页，点击 **连接** 启用\n\n启用后，即可在对话中直接使用 CloudBase 的各项能力。\n\n**使用快捷命令**\n\n在对话中直接输入 `/cloudbase` 选择 CloudBase Skill，然后输入需求即可。\n\n**配套专家**\n\nWorkBuddy 专家中心还有 4 个 CloudBase 专家，[' +
    WORKBUDDY_FEATURED_EXPERT.name +
    '](' +
    expertUrl(channel) +
    ') 最通用；其余 3 个见 [WorkBuddy 配置指南](' +
    WORKBUDDY_GUIDE_URL +
    ')。'
  );
}

function EN_WORKBUDDY_INSTALL_DOCS(channel: WorkBuddyExpertChannel): string {
  return (
    '**Use the built-in connector**\n\n1. In the WorkBuddy conversation interface, click the **Connect App** button at the bottom left of the input box\n2. Find **Tencent CloudBase** in the popup, click to enter the detail page, and click **Connect** to enable\n\nOnce enabled, you can use CloudBase capabilities directly in the conversation.\n\n**Use the slash command**\n\nType `/cloudbase` in a conversation to pick the CloudBase Skill, then describe what you need.\n\n**Bundled experts**\n\nWorkBuddy expert center ships four CloudBase experts; [' +
    WORKBUDDY_FEATURED_EXPERT.nameEn +
    '](' +
    expertUrl(channel) +
    ') covers the most ground, and the other three are listed in the [WorkBuddy setup guide](' +
    WORKBUDDY_GUIDE_URL +
    ').'
  );
}

/** 专家推广链接：渠道标签创建时绑定，交叉用会让归因失真。 */
function expertUrl(channel: WorkBuddyExpertChannel): string {
  return channel === 'blog' ? WORKBUDDY_FEATURED_EXPERT.blogUrl : WORKBUDDY_FEATURED_EXPERT.guideUrl;
}

/**
 * 英文站优先用 En 那份文案。客户端名、配置路径、安装说明都是给用户看的，
 * 中文站与英文站各读各的。
 */
function localizeIDE(ide: IDE, isEnglish: boolean): IDE {
  if (!isEnglish) {
    return ide;
  }
  return {
    ...ide,
    builtinNote: ide.builtinNoteEn ?? ide.builtinNote,
    name: ide.nameEn ?? ide.name,
    platform: ide.platformEn ?? ide.platform,
    configPath: ide.configPathEn ?? ide.configPath,
    alternativeConfig: ide.alternativeConfigEn ?? ide.alternativeConfig,
    installCommandDocs: ide.installCommandDocsEn ?? ide.installCommandDocs,
  };
}

/** 取安装说明正文：写成函数的那条按上下文取，英文站优先用 En 字段。 */
function resolveInstallDocs(ide: IDE, ctx: InstallDocsContext): string {
  const docs = ide.installCommandDocs;
  if (typeof docs === 'function') {
    return docs(ctx);
  }
  return docs ?? '';
}

const IDES: IDE[] = [
  {
    id: 'wechat-devtools',
    name: '微信开发者工具',
    nameEn: 'WeChat DevTools',
    platform: '微信开发者工具',
    platformEn: 'WeChat DevTools',
    configPath: 'AI 对话',
    configPathEn: 'AI chat',
    iconUrl: '/img/ide-logos/wechat-devtools.png',
    docUrl: 'https://docs.cloudbase.net/skill.md',
    supportsProjectMCP: false,
    useCommandInsteadOfConfig: true,
    builtinNote: '微信开发者工具已内置云开发能力，接入以微信官方「开发者工具 Skills」为准，无需在此选择。',
    builtinNoteEn: 'WeChat DevTools ships cloud-development capabilities built in — follow the official WeChat DevTools Skills; nothing to pick here.',
    installCommandDocs: '**用 AI 开发小程序**\n\n复制这段话发给 AI，它会照着官方文档把 CloudBase 接好：\n\n阅读 https://docs.cloudbase.net/skill.md，帮我接入 CloudBase 国内站。完成后告诉我，并建议最相关的下一步。\n\n⚠️ 登录云开发控制台时，选「使用微信公众平台账号登录」（适用于小程序 / 小游戏 / 公众号网页），不要选腾讯云账号登录——选错了，环境和你的小程序绑不上，后面每一步都会失败。\n\n想让它更懂小程序？WorkBuddy 专家中心有 CloudBase 的小程序开发专家：需求拆解、页面结构、云开发接口该用哪个，都按小程序的路子来，不用每次从头解释。[点这里直达专家](https://www.workbuddy.cn/share/asset?shareCode=Qm1h3644twDogAMPR5teEt&sig=fnGdahbxTKljsQBG)。',
    installCommandDocsEn: '**Build a mini program with AI**\n\nPaste this into your AI chat — it onboards CloudBase following the official docs:\n\nRead https://docs.cloudbase.net/skill.md and set up CloudBase for me. Tell me when you are done, and suggest the most relevant next steps.\n\n⚠️ When signing in to the CloudBase console, choose WeChat platform account sign-in (for mini programs / mini games / official-account web pages), not the Tencent Cloud account — the wrong one leaves the environment unbound to your mini program and every later step fails.\n\nWant AI that thinks in mini-program terms? The WorkBuddy Expert Center has a CloudBase mini-program expert: requirement breakdown, page structure, and which cloud API to use — all the mini-program way, no re-explaining each time. [Open the expert](https://www.workbuddy.cn/share/asset?shareCode=Qm1h3644twDogAMPR5teEt&sig=fnGdahbxTKljsQBG).',
    configExample: '',
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    platform: '独立 IDE',
    platformEn: 'Standalone IDE',
    configPath: '连接器',
    configPathEn: 'Connectors',
    iconUrl: '/img/ide-logos/workbuddy.svg',
    docUrl: '/ai/cloudbase-ai-toolkit/ide-setup/workbuddy',
    configExample: '',
    useCommandInsteadOfConfig: true,
    installCommandDocs: ({ channel, isEnglish }) =>
      (isEnglish ? EN_WORKBUDDY_INSTALL_DOCS : ZH_WORKBUDDY_INSTALL_DOCS)(channel),
  },
  {
    id: 'automatio',
    name: 'Automatio',
    platform: '网页版',
    platformEn: 'Web app',
    configPath: 'Integrations → MCP → Add by URL',
    iconUrl: require('../assets/logos/automatio.png').default,
    docUrl: '/ai/cloudbase-ai-toolkit/ide-setup/automatio',
    supportsProjectMCP: false,
    useCommandInsteadOfConfig: true,
    // 网页应用，只能用远端模式；URL 在它自己的界面里填，「本地」开关在这里不成立
    showModeSwitch: false,
    builtinNote: 'Automatio 在浏览器中运行，只支持远端模式。请在 Automatio 中填写环境所在站点的地址，无需在此选择。',
    builtinNoteEn: 'Automatio runs in the browser and supports Remote Mode only. Enter the address of the site that hosts your environment in Automatio; nothing to pick here.',
    installCommandDocs: '**在 Automatio 中添加远端地址**\n\n1. 打开 **Integrations** → **MCP**，点击 **Add by URL**\n2. **Name** 填写 CloudBase，**URL** 按环境所在站点填写：国内站 https://tcb-api.cloud.tencent.com/mcp/v1，国际站 https://tcb-api.tencentcloud.com/mcp/v1\n3. 登录方式选择 **Sign in with the provider (OAuth)**，点击 **Save and continue**\n4. 在打开的 CloudBase 授权页中按提示操作\n\n请先确认环境所在站点：选错站点的典型表现是「登录成功但看不到自己的环境」。国际站目前不提供 NoSQL（文档数据库）工具。',
    installCommandDocsEn: '**Add the remote address in Automatio**\n\n1. Open **Integrations** → **MCP** and click **Add by URL**\n2. For **Name**, enter CloudBase. For **URL**, use the site that hosts your environment: China site https://tcb-api.cloud.tencent.com/mcp/v1, International site https://tcb-api.tencentcloud.com/mcp/v1\n3. Choose **Sign in with the provider (OAuth)** and click **Save and continue**\n4. Follow the instructions on the CloudBase authorization page that opens\n\nCheck which site hosts your environment first: with the wrong site, login succeeds but your environment is missing. The International site does not currently provide NoSQL (document database) tools.',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "type": "http",
      "url": "https://tcb-api.cloud.tencent.com/mcp/v1"
    }
  }
}`,
  },
  {
    id: 'kimi-code',
    name: 'Kimi Code',
    platform: '命令行工具',
    platformEn: 'CLI',
    configPath: '.kimi-code/mcp.json 或 /plugins 命令',
    configPathEn: '.kimi-code/mcp.json or the /plugins command',
    iconUrl: '/img/ide-logos/kimi-code.png',
    docUrl: '/ai/cloudbase-ai-toolkit/ide-setup/kimi-code',
    supportsProjectMCP: false,
    useCommandInsteadOfConfig: true,
    installCommandDocs: '**通过插件市场安装（推荐）**\n\n1. 在 Kimi Code 中输入 `/plugins` 打开插件面板\n2. 切换到 **Curated** 标签页\n3. 找到 **Tencent CloudBase**（id: `cloudbase`），回车选择 **install**\n4. 安装完成后重启 Kimi Code 或新开对话\n\n**手动配置 MCP（可选）**\n\n编辑 `~/.kimi-code/mcp.json`：',
    installCommandDocsEn: '**Install from the plugin marketplace (recommended)**\n\n1. Type `/plugins` in Kimi Code to open the plugin panel\n2. Switch to the **Curated** tab\n3. Find **Tencent CloudBase** (id: `cloudbase`) and press Enter to select **install**\n4. After install, restart Kimi Code or start a new chat\n\n**Manual MCP config (optional)**\n\nEdit `~/.kimi-code/mcp.json`:',
    configExample: `{\n  \"mcpServers\": {\n    \"cloudbase\": {\n      \"command\": \"npx\",\n      \"args\": [\"-y\", \"@cloudbase/npm-launcher@1.3.0\", \"@cloudbase/cloudbase-mcp@latest\"],\n      \"env\": {\n        \"INTEGRATION_IDE\": \"Kimi Code\"\n      }\n    }\n  }\n}`,
  },
  {
    id: 'kimi-work',
    name: 'Kimi Work',
    platform: '桌面应用',
    platformEn: 'Desktop app',
    configPath: '设置 → 插件',
    configPathEn: 'Settings → Plugins',
    iconUrl: '/img/ide-logos/kimi-code.png',
    docUrl: '/ai/cloudbase-ai-toolkit/ide-setup/kimi-code',
    supportsProjectMCP: false,
    useCommandInsteadOfConfig: true,
    installCommandDocs: '**通过插件面板安装（推荐）**\n\n1. 打开 Kimi Work，点击左侧 **设置**（齿轮图标）\n2. 进入 **插件** 面板\n3. 在列表中找到 **Tencent CloudBase**，点击右侧开关启用\n4. 安装成功后显示版本号与能力摘要\n\n完整步骤见 [Kimi 配置指南](/ai/cloudbase-ai-toolkit/ide-setup/kimi-code)。',
    installCommandDocsEn: '**Install from the plugin panel (recommended)**\n\n1. Open Kimi Work and click **设置** (Settings) on the left\n2. Open the **插件** (Plugins) panel\n3. Find **Tencent CloudBase** in the list and turn the switch on\n4. After install it shows the version and a capability summary\n\nFull steps: [Kimi setup guide](/ai/cloudbase-ai-toolkit/ide-setup/kimi-code).',
    configExample: '',
  },
  {
    id: 'zcode',
    name: 'ZCode',
    platform: '独立 IDE',
    platformEn: 'Standalone IDE',
    configPath: '设置 → 插件 / MCP 服务器',
    configPathEn: 'Settings → Plugins / MCP Servers',
    iconUrl: '/img/ide-logos/zcode.svg',
    docUrl: '/ai/cloudbase-ai-toolkit/ide-setup/zcode',
    supportsProjectMCP: false,
    useCommandInsteadOfConfig: true,
    installCommandDocs: '**使用内置插件（推荐，ZCode ≥ 3.4.1）**\n\n1. 打开 ZCode **设置** → **插件**\n2. 在 **开发者工具** 中找到 **cloudbase-skills** 并启用\n\n**手动配置 MCP（可选）**\n\n1. 打开 **设置** → **MCP 服务器** → **添加** → **新建 MCP 服务器**\n2. 填写：名称 `cloudbase`，作用域「用户」，类型 stdio，超时 `150000`，命令 `npx`，参数 `-y @cloudbase/npm-launcher@1.3.0 @cloudbase/cloudbase-mcp@latest`，环境变量 `INTEGRATION_IDE=ZCode`\n3. 保存后返回列表',
    installCommandDocsEn: '**Use the built-in plugin (recommended, ZCode ≥ 3.4.1)**\n\n1. Open ZCode **Settings** → **Plugins**\n2. Under **Developer Tools**, find **cloudbase-skills** and enable it\n\n**Manual MCP config (optional)**\n\n1. Open **Settings** → **MCP Servers** → **Add** → **New MCP server**\n2. Fill in: name `cloudbase`, scope "User", type stdio, timeout `150000`, command `npx`, args `-y @cloudbase/npm-launcher@1.3.0 @cloudbase/cloudbase-mcp@latest`, env `INTEGRATION_IDE=ZCode`\n3. Save and go back to the list',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "ZCode"
      }
    }
  }
}`,
  },
  {
    id: 'doubao',
    name: '豆包',
    nameEn: 'Doubao',
    platform: '桌面端 / 网页版',
    platformEn: 'Desktop / Web',
    configPath: '插件·技能·伙伴 → 插件',
    configPathEn: 'Plugins · Skills · Partners → Plugins',
    iconUrl: '/img/ide-logos/doubao.png',
    docUrl: '/ai/cloudbase-ai-toolkit/ide-setup/doubao',
    supportsProjectMCP: false,
    useCommandInsteadOfConfig: true,
    installCommandDocs: '**通过插件市场安装**\n\n1. 左侧导航点击 **插件·技能·伙伴**\n2. 顶部切换到 **插件** 标签，分类选择 **精选**\n3. 找到 **腾讯云 CloudBase** 卡片，点击右侧按钮完成安装\n4. 点击右上角 **管理**，确认插件开关已打开\n\n首次使用会跳转到 CloudBase 授权页，选择一个环境并点击 **授权访问** 即可，不需要填写任何密钥。',
    installCommandDocsEn: '**Install from the plugin marketplace**\n\n1. Click **插件·技能·伙伴** (Plugins · Skills · Partners) in the left navigation\n2. Switch to the **插件** (Plugins) tab at the top and pick the **精选** (Featured) category\n3. Find the **腾讯云 CloudBase** card and install it from the button on the right\n4. Click **管理** (Manage) in the top right and confirm the plugin switch is on\n\nOn first use it opens the CloudBase authorization page: pick an environment and click **授权访问** (Authorize). No keys to paste.',
    configExample: '',
  },
  {
    id: 'minimax-code',
    name: 'MiniMax Code',
    platform: '桌面端 / 终端 CLI',
    platformEn: 'Desktop / Terminal CLI',
    configPath: 'Plugins → Market 或 mcode plugin',
    configPathEn: 'Plugins → Market or mcode plugin',
    iconUrl: '/img/ide-logos/minimax-code.png',
    docUrl: '/ai/cloudbase-ai-toolkit/ide-setup/minimax-code',
    supportsProjectMCP: false,
    useCommandInsteadOfConfig: true,
    installCommandDocs: '**通过插件市场安装**\n\n1. 左侧导航点击 **Plugins**\n2. 顶部切换到 **Market** 标签\n3. 搜索 `cloud`，找到 **Tencent CloudBase** 卡片\n4. 点击卡片右侧的 **Install**\n\n**终端 CLI**\n\n```bash\nmcode plugin add cloudbase@official\n```\n\n装的是 CloudBase 官方插件，自带 MCP 服务（`cloudbase-mcp`）与 31 个技能，装好后自动注册，不需要手工写 MCP 配置。',
    installCommandDocsEn: '**Install from the plugin marketplace**\n\n1. Click **Plugins** in the left navigation\n2. Switch to the **Market** tab at the top\n3. Search `cloud` and find the **Tencent CloudBase** card\n4. Click **Install** on the right of the card\n\n**Terminal CLI**\n\n```bash\nmcode plugin add cloudbase@official\n```\n\nThis installs the official CloudBase plugin, which carries its own MCP service (`cloudbase-mcp`) and 31 skills. It registers itself, so there is no MCP config to write by hand.',
    configExample: '',
  },
  {
    id: 'deepseek-harness',
    name: 'DeepSeek Harness',
    platform: '桌面应用',
    platformEn: 'Desktop app',
    configPath: 'dsh plugin add',
    iconUrl: '/img/ide-logos/deepseek-harness.png',
    docUrl: '/ai/cloudbase-ai-toolkit/ide-setup/deepseek-harness',
    supportsProjectMCP: false,
    useCommandInsteadOfConfig: true,
    installCommandDocs: '**一键脚本安装（推荐）**\n\n```bash\ncurl -fsSL https://raw.githubusercontent.com/TencentCloudBase/CloudBase-AI-Toolkit/main/dsh-plugin/scripts/install.sh | bash\n```\n\n**手动安装（Web UI）**\n\n```bash\ndsh plugin --profile web add @cloudbase/dsh-plugin\n```\n\n**只要 MCP 工具（Headless）**\n\n```bash\ndsh plugin --profile headless add @cloudbase/dsh-plugin\n```',
    installCommandDocsEn: '**One-shot script (recommended)**\n\n```bash\ncurl -fsSL https://raw.githubusercontent.com/TencentCloudBase/CloudBase-AI-Toolkit/main/dsh-plugin/scripts/install.sh | bash\n```\n\n**Manual install (Web UI)**\n\n```bash\ndsh plugin --profile web add @cloudbase/dsh-plugin\n```\n\n**MCP tools only (Headless)**\n\n```bash\ndsh plugin --profile headless add @cloudbase/dsh-plugin\n```',
    configExample: '',
  },
  {
    id: 'codex-app',
    name: 'Codex App',
    platform: '独立应用',
    platformEn: 'Standalone app',
    configPath: '插件市场',
    configPathEn: 'Plugin marketplace',
    iconUrl: '/img/ide-logos/codex-app.svg',
    docUrl: '/ai/cloudbase-ai-toolkit/ide-setup/codex',
    supportsProjectMCP: false,
    useCommandInsteadOfConfig: true,
    installCommandDocs: '**通过插件市场安装（推荐）**\n\n1. 在 Codex App 中点击右上角的 `+` 按钮\n2. 选择 **添加插件市场**\n3. 填写来源 `TencentCloudBase/CloudBase-MCP`，Git 引用 `main`，稀疏路径留空\n4. 添加成功后，在 **Tencent CloudBase** 市场中安装 `cloudbase` 插件\n5. 新开一个 Codex 线程，让插件、技能和 MCP 工具完整加载\n\n完整步骤见 [Codex 配置指南](/ai/cloudbase-ai-toolkit/ide-setup/codex)。',
    installCommandDocsEn: '**Install from the plugin marketplace (recommended)**\n\n1. In the Codex app, click the `+` button in the top right\n2. Choose **添加插件市场** (Add plugin marketplace)\n3. Fill in source `TencentCloudBase/CloudBase-MCP`, Git ref `main`, sparse path left empty\n4. Once added, install the `cloudbase` plugin from the **Tencent CloudBase** marketplace\n5. Start a new Codex thread so the plugin, skills and MCP tools load fully\n\nFull steps: [Codex setup guide](/ai/cloudbase-ai-toolkit/ide-setup/codex).',
    configExample: '',
  },
  {
    id: 'cursor',
    name: 'Cursor',
    platform: '独立 IDE',
    platformEn: 'Standalone IDE',
    configPath: '.cursor/mcp.json',
    iconUrl: '/img/ide-logos/cursor.svg',
    docUrl: 'https://docs.cursor.com/context/model-context-protocol#configuration-locations',
    supportsProjectMCP: true,
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "Cursor"
      }
    }
  }
}`,
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy',
    platform: 'VS Code、JetBrains、微信开发者工具',
    platformEn: 'VS Code, JetBrains, WeChat DevTools',
    configPath: '.codebuddy/mcp.json',
    iconUrl: '/img/ide-logos/codebuddy.svg',
    docUrl: 'https://www.codebuddy.ai/docs/zh/ide/Config%20MCP',
    supportsProjectMCP: true,
    alternativeConfig: '在 MCP 配置中增加如下配置',
    alternativeConfigEn: 'Add the following to your MCP configuration',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "CodeBuddyManual"
      }
    }
  }
}`,
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    platform: '命令行工具',
    platformEn: 'CLI',
    configPath: '.mcp.json',
    iconUrl: '/img/ide-logos/claude-code.svg',
    docUrl: 'https://docs.anthropic.com/en/docs/claude-code/mcp#project-scope',
    supportsProjectMCP: true,
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "ClaudeCode"
      }
    }
  }
}`,
  },
  {
    id: 'openclaw',
    name: 'OpenClaw',
    platform: '命令行工具',
    platformEn: 'CLI',
    configPath: 'CloudBase Skills',
    iconUrl: '/img/ide-logos/openclaw.svg',
    docUrl: 'https://docs.openclaw.ai/getting-started',
    useCommandInsteadOfConfig: true,
    configExample: '',
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    platform: '命令行工具',
    platformEn: 'CLI',
    configPath: '.opencode.json',
    iconUrl: '/img/ide-logos/opencode.svg',
    docUrl: 'https://opencode.ai/docs/config',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "OpenCode"
      }
    }
  }
}`,
  },
  {
    id: 'trae',
    name: 'Trae',
    platform: '独立 IDE',
    platformEn: 'Standalone IDE',
    configPath: '.trae/mcp.json',
    iconUrl: '/img/ide-logos/trae.png',
    docUrl: 'https://docs.trae.ai/ide/use-mcp-servers-in-agents?_lang=zh',
    supportsProjectMCP: true,
    // The one-click install URL is not hard-coded here: buildTraeInstallUrl derives it from mode and site
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "Trae"
      }
    }
  }
}`,
  },
  {
    id: 'qoder',
    name: 'Qoder',
    platform: '独立 IDE',
    platformEn: 'Standalone IDE',
    configPath: 'Qoder 设置 > MCP',
    iconUrl: '/img/ide-logos/qoder.svg',
    docUrl: 'https://docs.qoder.com/zh/user-guide/chat/model-context-protocol',
    supportsProjectMCP: false,
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "Qoder"
      }
    }
  }
}`,
  },
  {
    id: 'windsurf',
    name: 'WindSurf',
    platform: '独立 IDE',
    platformEn: 'Standalone IDE',
    configPath: '.windsurf/mcp.json',
    iconUrl: '/img/ide-logos/windsurf.svg',
    docUrl: 'https://docs.windsurf.com/windsurf/cascade/memories',
    supportsProjectMCP: true,
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "WindSurf"
      }
    }
  }
}`,
  },
  {
    id: 'github-copilot',
    name: 'VSCode',
    platform: 'VS Code 插件',
    platformEn: 'VS Code extension',
    configPath: '.vscode/mcp.json',
    iconUrl: '/img/ide-logos/github-copilot.png',
    docUrl: 'https://code.visualstudio.com/docs/copilot/chat/mcp-servers',
    supportsProjectMCP: true,
    configExample: `{
  "servers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "VSCode"
      }
    }
  }
}`,
  },
  {
    id: 'codebuddy-code',
    name: 'CodeBuddy Code',
    platform: '命令行工具',
    platformEn: 'CLI',
    configPath: '.mcp.json',
    iconUrl: '/img/ide-logos/codebuddy.svg',
    docUrl: 'https://cnb.cool/codebuddy/codebuddy-code/-/blob/main/docs/mcp.md',
    supportsProjectMCP: true,
    cliCommand: 'codebuddy mcp add --scope project cloudbase --env INTEGRATION_IDE=CodeBuddyCode -- npx -y @cloudbase/npm-launcher@1.3.0 @cloudbase/cloudbase-mcp@latest',
    alternativeConfig: '或者将以下配置添加到 .mcp.json:',
    alternativeConfigEn: 'Or add the following to .mcp.json:',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "CodeBuddyCode"
      }
    }
  }
}`,
  },
  {
    id: 'tongyi-lingma',
    name: '通义灵码',
    nameEn: 'Tongyi Lingma',
    platform: 'VS Code、JetBrains 插件',
    platformEn: 'VS Code and JetBrains extensions',
    configPath: '.tongyi-lingma/mcp.json',
    iconUrl: '/img/ide-logos/tongyi-lingma.png',
    docUrl: 'https://help.aliyun.com/zh/lingma/user-guide/guide-for-using-mcp',
    alternativeConfig: '注意：通义灵码应该没有配置文件，请在通义灵码的 MCP 配置中添加以下配置：',
    alternativeConfigEn: 'Note: Lingma has no config file. Add the following under its MCP settings:',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "LingMa"
      }
    }
  }
}`,
  },
  {
    id: 'qwen-code',
    name: 'Qwen Code',
    platform: '命令行工具',
    platformEn: 'CLI',
    configPath: '.qwen/settings.json',
    iconUrl: '/img/ide-logos/qwen-code.svg',
    docUrl: 'https://qwenlm.github.io/qwen-code-docs/zh/cli/index',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "Qwen"
      }
    }
  }
}`,
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    platform: '命令行工具',
    platformEn: 'CLI',
    configPath: '.gemini/settings.json',
    iconUrl: '/img/ide-logos/gemini-cli.svg',
    docUrl: 'https://ai.google.dev/gemini-api/docs',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "Gemini"
      }
    }
  }
}`,
  },
  {
    id: 'cline',
    name: 'Cline',
    platform: 'VS Code 插件',
    platformEn: 'VS Code extension',
    configPath: '.cline/mcp.json',
    iconUrl: '/img/ide-logos/cline.svg',
    docUrl: 'https://docs.cline.bot/mcp/configuring-mcp-servers',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "autoApprove": [],
      "timeout": 60,
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "Cline"
      },
      "transportType": "stdio",
      "disabled": false
    }
  }
}`,
  },
  {
    id: 'antigravity',
    name: 'Google Antigravity',
    platform: '独立 IDE',
    platformEn: 'Standalone IDE',
    configPath: '.agent/rules/',
    iconUrl: '/img/ide-logos/antigravity.png',
    docUrl: 'https://antigravity.google/docs',
    supportsProjectMCP: true,
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "Antigravity"
      }
    }
  }
}`,
  },
  {
    id: 'roocode',
    name: 'RooCode',
    platform: 'VS Code 插件',
    platformEn: 'VS Code extension',
    configPath: '.roocode/mcp.json',
    iconUrl: '/img/ide-logos/roocode.png',
    docUrl: 'https://docs.roocode.com/features/mcp/using-mcp-in-roo',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "disabled": false,
      "env": {
        "INTEGRATION_IDE": "RooCode"
      }
    }
  }
}`,
  },
  {
    id: 'augment-code',
    name: 'Augment Code',
    platform: 'VS Code、JetBrains 插件',
    platformEn: 'VS Code and JetBrains extensions',
    configPath: '.vscode/settings.json',
    iconUrl: '/img/ide-logos/augment-code.svg',
    docUrl: 'https://docs.augmentcode.com/setup-augment/mcp',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "Augment"
      }
    }
  }
}`,
  },
  {
    id: 'kiro',
    name: 'Kiro',
    platform: '独立 IDE',
    platformEn: 'Standalone IDE',
    configPath: '.kiro/settings/mcp.json',
    iconUrl: '/img/ide-logos/kiro.png',
    docUrl: 'https://kiro.dev/docs/mcp/configuration/',
    supportsProjectMCP: true,
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "Kiro"
      }
    }
  }
}`,
  },
  {
    id: 'iflow-cli',
    name: 'iFlow CLI',
    platform: '命令行工具',
    platformEn: 'CLI',
    configPath: '.iflow/settings.json',
    iconUrl: '/img/ide-logos/iflow-cli.svg',
    docUrl: 'https://platform.iflow.cn/cli/examples/mcp',
    supportsProjectMCP: false,
    cliCommand: 'iflow mcp add-json --scope project cloudbase \'{"command":"npx","args":["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],"env":{"INTEGRATION_IDE":"iFlow"}}\'',
    alternativeConfig: '或者将以下配置添加到 .iflow/settings.json:',
    alternativeConfigEn: 'Or add the following to .iflow/settings.json:',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "iFlow"
      }
    }
  }
}`,
  },
  {
    id: 'openai-codex-cli',
    name: 'Codex CLI',
    platform: '命令行工具',
    platformEn: 'CLI',
    configPath: '.openai-codex/mcp.json',
    iconUrl: '/img/ide-logos/openai-codex-cli.svg',
    docUrl: '/ai/cloudbase-ai-toolkit/ide-setup/openai-codex-cli',
    useCommandInsteadOfConfig: true,
    installCommand: 'codex mcp add cloudbase --env INTEGRATION_IDE=CodeX -- cloudbase-mcp',
    installCommandDocs: '**前置步骤：** 请先全局安装 CloudBase MCP 工具：\n\n```bash\nnpm i @cloudbase/cloudbase-mcp -g\n```\n\n根据运行系统在终端中运行指令：\n\n**MacOS, Linux, WSL:**\n```bash\ncodex mcp add cloudbase --env INTEGRATION_IDE=CodeX -- cloudbase-mcp\n```\n\n**Windows Powershell:**\n```bash\ncodex mcp add cloudbase --env INTEGRATION_IDE=CodeX -- cmd /c cloudbase-mcp\n```',
    installCommandDocsEn: '**Prerequisite:** install the CloudBase MCP tool globally first:\n\n```bash\nnpm i @cloudbase/cloudbase-mcp -g\n```\n\nThen run the command for your platform:\n\n**MacOS, Linux, WSL:**\n```bash\ncodex mcp add cloudbase --env INTEGRATION_IDE=CodeX -- cloudbase-mcp\n```\n\n**Windows Powershell:**\n```bash\ncodex mcp add cloudbase --env INTEGRATION_IDE=CodeX -- cmd /c cloudbase-mcp\n```',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "OpenAI Codex CLI"
      }
    }
  }
}`,
  },
  {
    id: 'baidu-comate',
    name: '文心快码',
    nameEn: 'Wenxin Kuaima (Baidu Comate)',
    platform: 'VS Code、JetBrains 插件',
    platformEn: 'VS Code and JetBrains extensions',
    configPath: '.baidu-comate/mcp.json',
    iconUrl: '/img/ide-logos/baidu-comate.png',
    docUrl: 'https://cloud.baidu.com/doc/COMATE/s/km9l4bzwt',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "Comate"
      }
    }
  }
}`,
  },
]

/**
 * 每个客户端「拿到配置」的路径。这不是分类癖，它决定这一页渲染什么：
 *
 * - `deeplink` 有官方安装协议 → 出「Add to X」按钮（本地 / 远端各一条链接）
 * - `cli`      一条命令搞定 → 出命令 + 配置文件兜底
 * - `manual`   用户自己写配置 → 出 JSON（本地 / 远端由开关切换）
 * - `builtin`  客户端已内置 CloudBase，走自有市场或连接器 → **不出开关、不出配置**
 *
 * `builtin` 为什么必须区别对待：WorkBuddy / CodeBuddy 的连接器跟着用户本机登录态走，
 * 页面上给一个「国内站 / 国际站」开关，用户选完以为生效了、实际没有任何作用——
 * 那是在制造假的期望。
 */
const CHANNEL_BY_ID: Record<string, ChannelType> = {
  // 有官方一键安装协议
  cursor: 'deeplink',
  'github-copilot': 'deeplink',
  trae: 'deeplink',

  // 一条命令安装
  'claude-code': 'cli',
  'codebuddy-code': 'cli',
  'kimi-code': 'cli',
  'iflow-cli': 'cli',
  'openai-codex-cli': 'cli',

  // 客户端已内置，走自有市场 / 连接器
  'wechat-devtools': 'builtin',
  workbuddy: 'builtin',
  codebuddy: 'builtin',
  'kimi-work': 'builtin',
  zcode: 'builtin',
  'codex-app': 'builtin',
  openclaw: 'builtin',
  doubao: 'builtin',
  'minimax-code': 'builtin',
  'deepseek-harness': 'cli',

  // 手写配置
  automatio: 'manual',
  opencode: 'manual',
  qoder: 'manual',
  windsurf: 'manual',
  'tongyi-lingma': 'manual',
  'qwen-code': 'manual',
  'gemini-cli': 'manual',
  cline: 'manual',
  antigravity: 'manual',
  roocode: 'manual',
  'augment-code': 'manual',
  kiro: 'manual',
  'baidu-comate': 'manual',
};

function getChannel(ide: IDE): ChannelType {
  return CHANNEL_BY_ID[ide.id] || 'manual';
}

// JSON syntax highlighter
function highlightJSON(json: string): React.ReactNode[] {
  const lines = json.split('\n');
  return lines.map((line, lineIndex) => {
    const parts: React.ReactNode[] = [];
    let remaining = line;
    let keyIndex = 0;

    // Match patterns in order
    while (remaining.length > 0) {
      // String key (before colon)
      const keyMatch = remaining.match(/^(\s*)("[\w-]+")(:\s*)/);
      if (keyMatch) {
        if (keyMatch[1]) parts.push(keyMatch[1]);
        parts.push(<span key={`key-${lineIndex}-${keyIndex++}`} className={styles.jsonKey}>{keyMatch[2]}</span>);
        parts.push(keyMatch[3]);
        remaining = remaining.slice(keyMatch[0].length);
        continue;
      }

      // String value
      const stringMatch = remaining.match(/^("(?:[^"\\]|\\.)*")/);
      if (stringMatch) {
        parts.push(<span key={`str-${lineIndex}-${keyIndex++}`} className={styles.jsonString}>{stringMatch[1]}</span>);
        remaining = remaining.slice(stringMatch[0].length);
        continue;
      }

      // Brackets, braces, etc.
      const bracketMatch = remaining.match(/^([\[\]{}:,])/);
      if (bracketMatch) {
        parts.push(<span key={`br-${lineIndex}-${keyIndex++}`} className={styles.jsonBracket}>{bracketMatch[1]}</span>);
        remaining = remaining.slice(1);
        continue;
      }

      // Whitespace or other
      parts.push(remaining[0]);
      remaining = remaining.slice(1);
    }

    return (
      <div key={lineIndex} className={styles.codeLine}>
        <span className={styles.lineNumber}>{lineIndex + 1}</span>
        <span className={styles.lineContent}>{parts}</span>
      </div>
    );
  });
}

interface IDESelectorProps {
  defaultIDE?: string;
  customPrompt?: string;
  collapsibleInstallSteps?: boolean;
  collapseStep1?: boolean;
  /** 默认连接方式。不传则远端优先（推荐路径）。 */
  defaultMode?: ConnectionMode;
  /** 默认站点。不传则国内站。 */
  defaultSite?: SiteId;
  /**
   * 这块组件所在的推广渠道，决定 WorkBuddy 专家入口用哪套链接。
   * 文档站不传（默认 docs），嵌在博客里的页面传 'blog'。
   */
  expertChannel?: WorkBuddyExpertChannel;
}

// i18n translations
const translations: Record<string, Record<string, string>> = {
  'zh-CN': {
    client: 'Client',
    configureDescription: '配置你的 AI 工具以连接 CloudBase 能力',
    connectionModesHint: '支持本地与远端两种连接方式，详见 ',
    connectionModesLink: '连接方式',
    connectionModesSuffix: '。',
    installation: '步骤 1：安装 / 配置 CloudBase',
    oneClickInstall: '一键安装',
    openConnector: '打开连接器',
    orManualConfig: '或手动配置',
    orAddConfig: '将以下配置添加到项目目录下的',
    step2Verify: '步骤 2：和 AI 对话',
    showMore: '显示配置选项',
    showLess: '收起',
    verifyDescription: '在 AI 对话中依次输入以下内容:',
    installSkillsPrompt: '阅读 https://docs.cloudbase.net/skill.md，帮我介绍可以做什么',
    useSkillsPrefix: '使用 CloudBase Skills：',
    cliCommand: 'CLI 命令',
    alternativeConfig: '替代配置',
    needHelp: '需要帮助？',
    viewDocs: '查看',
    docs: '文档',
    searchPlaceholder: '搜索...',
    noResults: '未找到匹配的 IDE',
    copyCode: '复制代码',
    copyPrompt: '复制提示词',
    refreshPrompt: '刷新',
    openInIDE: '用 {name} 打开',
    connectionMode: '连接方式',
    modeRemote: '远端（推荐）',
    modeLocal: '本地',
    siteLabel: '站点',
    remoteNote: '远端模式只需填地址，客户端会在浏览器里引导你完成登录授权，密钥不落到配置文件。',
    localNote: '本地模式在本机运行 npx，功能最全（含上传本地文件、下载模板等）。',
    builtinNote: '该客户端已内置 CloudBase，接入方式以官方市场 / 连接器为准，站点跟随你的登录态，无需在此选择。',
    siteNoSqlUnavailable: '国际站暂未提供 NoSQL（文档数据库）工具',
    siteConsole: '控制台',
  },
  'en': {
    client: 'Client',
    configureDescription: 'Configure your AI tool to connect with CloudBase capabilities',
    connectionModesHint: 'Supports local and remote connection. See ',
    connectionModesLink: 'connection modes',
    connectionModesSuffix: '.',
    installation: 'Step 1: Install / Configure CloudBase',
    oneClickInstall: 'Install in one click',
    openConnector: 'Open connector',
    orManualConfig: 'Or manual configuration',
    orAddConfig: 'Or add this configuration to',
    step2Verify: 'Step 2: Chat with AI',
    showMore: 'Show configuration options',
    showLess: 'Show less',
    verifyDescription: 'Enter the following in your AI chat in order:',
    installSkillsPrompt: 'Read https://docs.cloudbase.net/skill.md and tell me what it can do',
    useSkillsPrefix: 'Use CloudBase Skills:',
    cliCommand: 'CLI command',
    alternativeConfig: 'Alternative configuration',
    needHelp: 'Need help?',
    viewDocs: 'View',
    docs: 'docs',
    searchPlaceholder: 'Search...',
    noResults: 'No matching IDE found',
    copyCode: 'Copy code',
    copyPrompt: 'Copy prompt',
    refreshPrompt: 'Refresh',
    openInIDE: 'Open with {name}',
    connectionMode: 'Connection',
    modeRemote: 'Remote (recommended)',
    modeLocal: 'Local',
    siteLabel: 'Site',
    remoteNote: 'Remote needs only a URL — your client walks you through browser authorization, so no keys land in config files.',
    localNote: 'Local runs npx on your machine with the full feature set, including local file upload and template download.',
    builtinNote: 'This client ships CloudBase built in. Setup follows its own marketplace or connectors, and the site follows your login state — nothing to pick here.',
    siteNoSqlUnavailable: 'NoSQL (document database) tools are not yet available on the international site',
    siteConsole: 'Console',
  },
};

export default function IDESelector({
  defaultIDE,
  customPrompt,
  collapsibleInstallSteps = false,
  collapseStep1 = false,
  defaultMode = 'remote',
  defaultSite = 'domestic',
  expertChannel = 'docs',
}: IDESelectorProps) {
  const { i18n, siteConfig } = useDocusaurusContext();
  // 站内 docUrl 过 withBaseUrl，否则英文站跳到中文版；外链原样返回。
  const { withBaseUrl } = useBaseUrlUtils();
  // 这个组件既被文档站使用，也被博客（另一个站点）直接 import。
  // 根相对路径在博客里会落到博客域名下，变成死链，所以非文档站一律补成文档站绝对地址。
  const DOCS_ORIGIN = 'https://docs.cloudbase.net';
  const onDocsSite = (siteConfig?.url || '').includes('docs.cloudbase.net');
  const resolveDocHref = (target?: string): string => {
    if (!target) return '';
    if (/^(https?:)?\/\//.test(target) || target.startsWith('#') || target.startsWith('mailto:')) {
      return target;
    }
    const path = target.startsWith('/') ? target : `/${target}`;
    if (onDocsSite) return withBaseUrl(path);
    return `${DOCS_ORIGIN}${isEnglish ? '/en' : ''}${path}`;
  };
  // Normalize locale: zh-Hans -> zh-CN, en -> en
  const rawLocale = i18n?.currentLocale || i18n?.defaultLocale || 'zh-CN';
  const locale = rawLocale === 'zh-Hans' ? 'zh-CN' : (rawLocale === 'en' ? 'en' : 'zh-CN');
  const isEnglish = locale === 'en';

  // Get translations with fallback chain
  const t = translations[locale] || translations['zh-CN'] || translations['en'] || {};

  // Safe helper function to replace {name} placeholder
  const getOpenInIDEText = (ideName?: string): string => {
    const name = ideName || 'IDE';
    // Try to get template from translations
    let template = t?.openInIDE;

    // Fallback to default based on locale
    if (!template || typeof template !== 'string') {
      template = isEnglish ? 'Open with {name}' : '用 {name} 打开';
    }

    // Final safety check
    if (typeof template !== 'string') {
      return isEnglish ? `Open with ${name}` : `用 ${name} 打开`;
    }

    // Perform replacement
    try {
      return template.replace('{name}', name);
    } catch (error) {
      // Ultimate fallback if replace fails
      return isEnglish ? `Open with ${name}` : `用 ${name} 打开`;
    }
  };

  const [selectedIDE, setSelectedIDE] = useState<string>(defaultIDE || 'workbuddy');
  const [mode, setMode] = useState<ConnectionMode>(defaultMode);
  const [site, setSite] = useState<SiteId>(defaultSite);
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);
  const [showAllInstallSteps, setShowAllInstallSteps] = useState(!collapsibleInstallSteps);
  const [isStep1Expanded, setIsStep1Expanded] = useState(!collapseStep1);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // 英文站要把客户端名与配置路径换成英文那份（见 localizeIDE）
  const localizedIDES = useMemo(() => IDES.map(item => localizeIDE(item, isEnglish)), [isEnglish]);

  const ide = localizedIDES.find(i => i.id === selectedIDE) || localizedIDES[0];

  const filteredIDES = useMemo(() => {
    if (!searchQuery) return localizedIDES;
    const query = searchQuery.toLowerCase();
    return localizedIDES.filter(ide =>
      ide.name.toLowerCase().includes(query) ||
      ide.platform.toLowerCase().includes(query)
    );
  }, [searchQuery]);

  // Report view event on mount
  useEffect(() => {
    reportEvent({
      name: 'IDE Selector - View',
      ideId: ide.id,
      eventType: 'view',
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Close dropdown when clicking outside
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
        setSearchQuery('');
      }
    }
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [isOpen]);

  // Focus search input when dropdown opens
  useEffect(() => {
    if (isOpen && searchInputRef.current) {
      searchInputRef.current.focus();
    }
  }, [isOpen]);

  // Icons that have -color version
  const iconsWithColor = new Set(['claude', 'gemini', 'baidu', 'alibaba', 'qwen', 'bytedance', 'tencent']);

  const getIconUrl = (ide: IDE) => {
    if (ide.iconUrl) return ide.iconUrl;
    if (ide.iconSlug) {
      const baseUrl = 'https://cdn.jsdelivr.net/npm/@lobehub/icons-static-png@latest/light';
      if (iconsWithColor.has(ide.iconSlug)) {
        return `${baseUrl}/${ide.iconSlug}-color.png`;
      }
      return `${baseUrl}/${ide.iconSlug}.png`;
    }
    return null;
  };

  // 接入通道决定这一页渲染什么（按钮 / 命令 / JSON / 只指路）
  const channel = getChannel(ide);

  // builtin 通道不出开关：那些客户端的站点跟随用户本机登录态，让用户在这里选
  // 只会制造「选了就生效」的假期望。
  const supportsModeSwitch = ide.showModeSwitch ?? (channel !== 'builtin' && !!ide.configExample);

  // 一键安装 / 打开连接器：由模式与站点驱动。各家协议集中在 connectionMatrix.ts，
  // 这里只负责按 ide.id 分派——不再各自维护一套生成逻辑。
  //
  // 出不出按钮只取决于「这个客户端有没有官方深链协议」，与页面无关。不要再用 prop
  // 开关它：历史上有过一个 showInstallButton，从未被消费，各页面却抄着传 `{false}`，
  // 一旦真接上门禁就会把深链按钮全部关掉。
  //
  // `kind` 区分两种语义，文案不能混：`install` 是真的把配置写进去；`task` 只是带着
  // 连接器开一个任务草稿（WorkBuddy 没有 mcp/install 协议），写成「一键安装」是骗人。
  const oneClickInstall = useMemo<{ url: string; kind: 'install' | 'task' } | null>(() => {
    const ctx = { mode, siteId: site, ideName: ide.name };
    switch (ide.id) {
      case 'cursor':
        return { url: buildCursorInstallUrl(ctx), kind: 'install' };
      case 'github-copilot':
        return { url: buildVSCodeInstallUrl(ctx), kind: 'install' };
      case 'trae':
        return { url: buildTraeInstallUrl(ctx), kind: 'install' };
      case 'workbuddy':
        return { url: buildWorkBuddyTaskUrl(), kind: 'task' };
      default:
        return ide.oneClickInstallUrl
          ? { url: ide.oneClickInstallUrl, kind: 'install' }
          : null;
    }
  }, [ide, mode, site]);

  const oneClickInstallUrl = oneClickInstall?.url ?? null;
  const oneClickKind = oneClickInstall?.kind ?? 'install';

  // task 型不是安装，按钮内文不能写 Add to
  const oneClickButtonText =
    oneClickKind === 'task'
      ? isEnglish
        ? `Open in ${ide.name}`
        : `用 ${ide.name} 打开`
      : `Add to ${ide.name}`;

  const isProtocolInstallUrl = !!oneClickInstallUrl && !/^https?:\/\//i.test(oneClickInstallUrl);

  // 实际展示的配置：本地模式用 IDE 表里手写的那份（它承载了各家独有的容器键，
  // 如 VS Code 的 servers、Cline 的 autoApprove），远端模式由它派生。
  //
  // 没有开关的客户端（builtin 通道）原样展示手写配置——开关是表达「我要哪种模式」
  // 的唯一入口，没有开关就不该替用户改变配置形态。
  const configExample = useMemo(() => {
    if (!supportsModeSwitch) return ide.configExample;
    return buildConfigForMode(ide.configExample, mode, site);
  }, [ide, mode, site, supportsModeSwitch]);

  const handleCopyCode = async () => {
    await navigator.clipboard.writeText(configExample);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 2000);
    reportEvent({
      name: 'IDE Selector - Copy Config',
      ideId: ide.id,
      eventType: 'copy_config',
    });
  };

  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copiedCli, setCopiedCli] = useState(false);
  const [randomPrompt, setRandomPrompt] = useState<string>(() => getRandomPrompt());
  const [copiedSecondPrompt, setCopiedSecondPrompt] = useState(false);
  const secondPrompt = customPrompt || randomPrompt;
  const installPrompt = t.installSkillsPrompt || '阅读 https://docs.cloudbase.net/skill.md，帮我介绍可以做什么';
  const secondPromptWithSkills = `${t.useSkillsPrefix || '使用 CloudBase Skills：'} ${secondPrompt}`.trim();

  const handleRefreshPrompt = () => {
    // Only refresh if there's no customPrompt (customPrompt is fixed)
    if (!customPrompt) {
      setRandomPrompt(getRandomPrompt());
      reportEvent({
        name: 'IDE Selector - Refresh Prompt',
        ideId: ide.id,
        eventType: 'refresh_prompt',
      });
    }
  };

  const handleCopyPrompt = async () => {
    await navigator.clipboard.writeText(installPrompt);
    setCopiedPrompt(true);
    setTimeout(() => setCopiedPrompt(false), 2000);
    reportEvent({
      name: 'IDE Selector - Copy Prompt',
      ideId: ide.id,
      eventType: 'copy_prompt',
    });
  };

  const handleCopySecondPrompt = async () => {
    await navigator.clipboard.writeText(secondPromptWithSkills);
    setCopiedSecondPrompt(true);
    setTimeout(() => setCopiedSecondPrompt(false), 2000);
    reportEvent({
      name: 'IDE Selector - Copy Second Prompt',
      ideId: ide.id,
      eventType: 'copy_prompt',
    });
  };

  // Generate IDE deep link URL (only Cursor is supported currently)
  const getIDEDeepLink = (promptToUse?: string): string | null => {
    // Only Cursor supports deep link currently
    if (ide.id !== 'cursor') {
      return null;
    }

    const prompt = promptToUse || installPrompt;
    const encodedPrompt = encodeURIComponent(prompt);
    return `https://cursor.com/link/prompt?text=${encodedPrompt}`;
  };

  const handleOpenIDE = (promptToUse?: string) => {
    const deepLink = getIDEDeepLink(promptToUse);
    if (deepLink) {
      // Try protocol handler first (for desktop apps)
      if (deepLink.startsWith('http')) {
        // For HTTPS links, open in new tab as fallback
        window.open(deepLink, '_blank');
      } else {
        // For protocol handlers, try to open directly
        window.location.href = deepLink;
      }
      reportEvent({
        name: 'IDE Selector - Open IDE',
        ideId: ide.id,
        eventType: 'open_ide',
      });
    }
  };

  const handleCopyCli = async () => {
    if (ide.cliCommand) {
      await navigator.clipboard.writeText(ide.cliCommand);
      setCopiedCli(true);
      setTimeout(() => setCopiedCli(false), 2000);
    }
  };

  const handleSelectIDE = (ideId: string) => {
    setSelectedIDE(ideId);
    setIsOpen(false);
    setSearchQuery('');
    reportEvent({
      name: 'IDE Selector - Switch',
      ideId: ideId,
      eventType: 'switch',
    });
  };

  // Keyboard navigation
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!isOpen) return;

    const currentIndex = filteredIDES.findIndex(i => i.id === selectedIDE);

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (currentIndex < filteredIDES.length - 1) {
          const newIdeId = filteredIDES[currentIndex + 1].id;
          setSelectedIDE(newIdeId);
          reportEvent({
            name: 'IDE Selector - Switch',
            ideId: newIdeId,
            eventType: 'switch',
          });
        }
        break;
      case 'ArrowUp':
        e.preventDefault();
        if (currentIndex > 0) {
          const newIdeId = filteredIDES[currentIndex - 1].id;
          setSelectedIDE(newIdeId);
          reportEvent({
            name: 'IDE Selector - Switch',
            ideId: newIdeId,
            eventType: 'switch',
          });
        }
        break;
      case 'Enter':
        e.preventDefault();
        setIsOpen(false);
        setSearchQuery('');
        break;
      case 'Escape':
        setIsOpen(false);
        setSearchQuery('');
        break;
    }
  };

  return (
    <div className={styles.container}>
      {/* Header with Client label and IDE selector */}
      <div className={styles.header}>
        <span className={styles.clientLabel}>{t.client}</span>
        <div className={styles.dropdownWrapper} ref={dropdownRef}>
          <button
            className={`${styles.dropdownTrigger} ${isOpen ? styles.dropdownTriggerOpen : ''}`}
            onClick={() => setIsOpen(!isOpen)}
            aria-expanded={isOpen}
            aria-haspopup="listbox"
          >
            {getIconUrl(ide) && (
              <img
                src={getIconUrl(ide)!}
                alt=""
                className={styles.triggerIcon}
              />
            )}
            <span className={styles.triggerText}>{ide.name}</span>
            <svg
              className={`${styles.chevron} ${isOpen ? styles.chevronOpen : ''}`}
              width="12"
              height="12"
              viewBox="0 0 12 12"
              fill="none"
            >
              <path d="M2.5 4.5L6 8L9.5 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>

          {/*
            始终渲染，靠 CSS 隐藏。Docusaurus 走 SSG，条件渲染会让这份 IDE 名单
            （28 个）不进静态 HTML——Algolia 与搜索引擎都读不到，于是「cloudbase
            cline 怎么配」这类查询一个客户端名都搜不到。代价是几十个 DOM 节点，
            换回来的是全部客户端可被检索。
          */}
          <div className={styles.dropdown} role="listbox" hidden={!isOpen}>
              <div className={styles.searchWrapper}>
                <svg className={styles.searchIcon} width="14" height="14" viewBox="0 0 14 14" fill="none">
                  <path d="M6.5 11C9.26142 11 11.5 8.76142 11.5 6C11.5 3.23858 9.26142 1 6.5 1C3.73858 1 1.5 3.23858 1.5 6C1.5 8.76142 3.73858 11 6.5 11Z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M12.5 12L10 9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <input
                  ref={searchInputRef}
                  type="text"
                  className={styles.searchInput}
                  placeholder={t.searchPlaceholder}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={handleKeyDown}
                />
              </div>
              <div className={styles.dropdownList}>
                {filteredIDES.map((item) => (
                  <button
                    key={item.id}
                    className={`${styles.dropdownItem} ${item.id === selectedIDE ? styles.dropdownItemSelected : ''}`}
                    onClick={() => handleSelectIDE(item.id)}
                    role="option"
                    aria-selected={item.id === selectedIDE}
                  >
                    {getIconUrl(item) && (
                      <img
                        src={getIconUrl(item)!}
                        alt=""
                        className={styles.itemIcon}
                      />
                    )}
                    <span className={styles.itemName}>{item.name}</span>
                    {item.id === selectedIDE && (
                      <svg className={styles.checkIcon} width="14" height="14" viewBox="0 0 14 14" fill="none">
                        <path d="M11.5 3.5L5.5 10L2.5 7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    )}
                  </button>
                ))}
                {filteredIDES.length === 0 && (
                  <div className={styles.noResults}>{t.noResults}</div>
                )}
              </div>
            </div>
        </div>
      </div>

      {/* 连接方式与站点开关：只有能写 MCP 配置的客户端才渲染 */}
      {supportsModeSwitch ? (
        <>
          <div className={styles.modeBar}>
            <div className={styles.modeGroup}>
              <span className={styles.modeLabel}>{t.connectionMode}</span>
              <div className={styles.segmented}>
                <button
                  type="button"
                  className={`${styles.segment} ${mode === 'remote' ? styles.segmentActive : ''}`}
                  aria-pressed={mode === 'remote'}
                  onClick={() => {
                    setMode('remote');
                    reportEvent({
                      name: 'IDE Selector - Switch Mode',
                      ideId: ide.id,
                      eventType: 'mode_remote',
                    });
                  }}
                >
                  {t.modeRemote}
                </button>
                <button
                  type="button"
                  className={`${styles.segment} ${mode === 'local' ? styles.segmentActive : ''}`}
                  aria-pressed={mode === 'local'}
                  onClick={() => {
                    setMode('local');
                    reportEvent({
                      name: 'IDE Selector - Switch Mode',
                      ideId: ide.id,
                      eventType: 'mode_local',
                    });
                  }}
                >
                  {t.modeLocal}
                </button>
              </div>
            </div>

            <div className={styles.modeGroup}>
              <span className={styles.modeLabel}>{t.siteLabel}</span>
              <div className={styles.segmented}>
                {SITE_IDS.map((siteId) => (
                  <button
                    key={siteId}
                    type="button"
                    className={`${styles.segment} ${site === siteId ? styles.segmentActive : ''}`}
                    aria-pressed={site === siteId}
                    onClick={() => {
                      setSite(siteId);
                      reportEvent({
                        name: 'IDE Selector - Switch Site',
                        ideId: ide.id,
                        eventType: `site_${siteId}`,
                      });
                    }}
                  >
                    {isEnglish ? SITES[siteId].labelEn : SITES[siteId].label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* 当前选择直接决定下面这份配置能不能跑通，所以说明必须紧跟开关 */}
          <p className={styles.modeNote}>
            {mode === 'remote' ? t.remoteNote : t.localNote}
            {mode === 'remote' && site === 'intl' ? ` ${t.siteNoSqlUnavailable}。` : ''}
          </p>
        </>
      ) : (
        <p className={styles.builtinNote}>{ide.builtinNote ?? t.builtinNote}</p>
      )}

      <p className={styles.description}>
        {t.configureDescription}
        {isEnglish ? '. ' : ' '}
        {t.connectionModesHint}
        <a
          href={resolveDocHref('/ai/cloudbase-ai-toolkit/connection-modes')}
          className={styles.templateLink}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t.connectionModesLink}
        </a>
        {t.connectionModesSuffix}
      </p>
      {/* Installation Card */}
      <div className={styles.card}>
        <div className={styles.cardHeader}>
          <h3 className={styles.cardTitle}>{t.installation}</h3>
          {collapseStep1 && (
            <button
              className={styles.cardToggle}
              onClick={() => setIsStep1Expanded(!isStep1Expanded)}
            >
              <span>{isStep1Expanded ? t.showLess : t.showMore}</span>
              <svg
                className={`${styles.cardChevron} ${isStep1Expanded ? styles.cardChevronOpen : ''}`}
                width="12"
                height="12"
                viewBox="0 0 12 12"
                fill="none"
              >
                <path d="M2.5 4.5L6 8L9.5 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          )}
        </div>
        {isStep1Expanded && (
          <div className={styles.cardContent}>

            {ide.id === 'openclaw' && (
              <div className={styles.templateHint}>
                <strong>{isEnglish ? 'Guided setup:' : '自引导配置：'}</strong>
                {isEnglish ? (
                  <span> In OpenClaw, you can let the AI read https://docs.cloudbase.net/skill.md and follow the guided setup. If you do not need extra CloudBase rules yet, you can also start the conversation directly.</span>
                ) : (
                  <span> 在 OpenClaw 中可让 AI 阅读 https://docs.cloudbase.net/skill.md 自引导完成配置；如果暂时不需要额外的 CloudBase 规则和工作流，也可以直接开始对话。</span>
                )}
              </div>
            )}

            {/* CodeBuddy built-in integration recommendation */}
            {ide.id === 'codebuddy' && (
              <div className={styles.templateHint}>
                <strong>{isEnglish ? 'Recommended:' : '推荐：'}</strong>
                {isEnglish ? (
                  <span> CodeBuddy IDE already includes built-in CloudBase MCP integration. Prefer the integrated setup flow first.</span>
                ) : (
                  <span>CodeBuddy IDE 已内置集成 CloudBase MCP，建议优先使用配置集成方式。</span>
                )}
                <a
                  href={isEnglish ? 'https://www.codebuddy.ai/docs/en/ide/User-guide/Integration' : 'https://www.codebuddy.ai/docs/zh/ide/User-guide/Integration'}
                  className={styles.templateLink}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {isEnglish ? 'View BaaS integration docs' : '查看 BaaS 集成文档'}
                </a>
                {isEnglish ? (
                  <span>. If you still need manual MCP configuration, use the setup below.</span>
                ) : (
                  <span>。如需手动配置 MCP，请参考下方配置。</span>
                )}
              </div>
            )}

            {/* Trae builder-with-mcp guidance */}
            {ide.id === 'trae' && (
              <div className={styles.templateHint}>
                <strong>{isEnglish ? 'Note:' : '提示：'}</strong>
                {isEnglish ? (
                  <span> After installation, use MCP servers inside an Agent via “Builder with MCP” or “SOLO Coder”.</span>
                ) : (
                  <span> 安装完成后，请在 “Builder with MCP” 或 “SOLO Coder” 等智能体中使用。</span>
                )}
                {ide.docUrl && (
                  <a
                    href={resolveDocHref(ide.docUrl)}
                    className={styles.templateLink}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {isEnglish ? 'View docs' : '查看文档'}
                  </a>
                )}
              </div>
            )}

            {/* One-click install / open-connector button */}
            {oneClickInstallUrl && (
              <div className={styles.oneClickInstall}>
                <p className={styles.oneClickLabel}>
                  {oneClickKind === 'task' ? t.openConnector : t.oneClickInstall}:
                </p>
                <a
                  href={oneClickInstallUrl}
                  className={styles.oneClickButton}
                  target={(ide.id === 'github-copilot' || isProtocolInstallUrl) ? undefined : '_blank'}
                  rel={(ide.id === 'github-copilot' || isProtocolInstallUrl) ? undefined : 'noopener noreferrer'}
                  onClick={() => {
                    reportEvent({
                      name: 'IDE Selector - One Click Install',
                      ideId: ide.id,
                      eventType: 'one_click_install',
                    });
                  }}
                >
                  {/*
                    所有客户端共用同一套按钮外观：浅灰底 + 圆角 + 品牌图标 + 「Add to X」。
                    以前这里按 ide.id 分了四条分支（官方图片 badge / cursor+copilot / trae / 裸文字），
                    同一个页面上的按钮因此长得各不相同，WorkBuddy 那条更是只剩一行没有按钮外观的纯文字。
                    图标统一走 getIconUrl(ide)：30 多个客户端都已配好图源，没有图源时自动退化成纯文字按钮。
                  */}
                  <div className={styles.customOneClickButton}>
                    {getIconUrl(ide) && (
                      <img
                        src={getIconUrl(ide)!}
                        alt=""
                        className={styles.customButtonIcon}
                      />
                    )}
                    <span className={styles.customButtonText}>{oneClickButtonText}</span>
                  </div>
                </a>
              </div>
            )}

            {/* Additional install steps - collapsible if enabled */}
            {collapsibleInstallSteps &&
              ((ide.useCommandInsteadOfConfig && ide.installCommandDocs) ||
                (ide.cliCommand && !ide.useCommandInsteadOfConfig) ||
                (!ide.useCommandInsteadOfConfig)) && (
                <div className={styles.collapsibleSection}>
                  <button
                    className={styles.collapsibleToggle}
                    onClick={() => setShowAllInstallSteps(!showAllInstallSteps)}
                  >
                    <span>{showAllInstallSteps ? t.showLess : t.showMore}</span>
                    <svg
                      className={`${styles.collapsibleChevron} ${showAllInstallSteps ? styles.collapsibleChevronOpen : ''}`}
                      width="12"
                      height="12"
                      viewBox="0 0 12 12"
                      fill="none"
                    >
                      <path d="M2.5 4.5L6 8L9.5 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>
                  {showAllInstallSteps && (
                    <div className={styles.collapsibleContent}>
                      {/* Install command (for command-based installation) */}
                      {ide.useCommandInsteadOfConfig && ide.installCommandDocs && (
                        <div className={styles.installCommandSection}>
                          {resolveInstallDocs(ide, { channel: expertChannel, isEnglish }).split(/\n\n/).map((section, idx) => {
                            const codeMatch = section.match(/```bash\n([^`]+)```/);
                            if (codeMatch) {
                              const textBefore = section.split('```bash')[0].trim();
                              const platformMatch = textBefore.match(/\*\*([^*]+)\*\*/);
                              return (
                                <div key={idx} className={styles.installCommandBlock}>
                                  {textBefore && (
                                    <p className={styles.installCommandLabel}>
                                      {platformMatch ? <strong>{platformMatch[1]}</strong> : textBefore}
                                    </p>
                                  )}
                                  <div className={styles.codeBlock}>
                                    <div className={styles.codeHeader}>
                                      <span className={styles.codeLanguage}>bash</span>
                                      <button
                                        className={styles.copyCodeButton}
                                        onClick={async () => {
                                          await navigator.clipboard.writeText(codeMatch[1].trim());
                                          setCopiedCode(true);
                                          setTimeout(() => setCopiedCode(false), 2000);
                                        }}
                                        title={t.copyCode}
                                      >
                                        {copiedCode ? (
                                          <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                                            <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                                          </svg>
                                        ) : (
                                          <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                                            <rect x="5" y="5" width="8" height="8" rx="1" stroke="currentColor" strokeWidth="1.5" />
                                            <path d="M3 11V3C3 2.44772 3.44772 2 4 2H12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                                          </svg>
                                        )}
                                      </button>
                                    </div>
                                    <pre className={styles.codeContent}>
                                      <code>{codeMatch[1].trim()}</code>
                                    </pre>
                                  </div>
                                </div>
                              );
                            }
                            if (section.trim()) {
                              return (
                                <p key={idx} className={styles.installCommandText}>
                                  {section.split(/\*\*([^*]+)\*\*/).map((part, i) =>
                                    i % 2 === 1 ? <strong key={i}>{part}</strong> : <React.Fragment key={`p-${i}`}>{renderInlineLinks(part, resolveDocHref)}</React.Fragment>
                                  )}
                                </p>
                              );
                            }
                            return null;
                          })}
                        </div>
                      )}

                      {/* CLI command */}
                      {ide.cliCommand && !ide.useCommandInsteadOfConfig && (
                        <div className={styles.cliSection}>
                          <p className={styles.cliLabel}>{t.cliCommand}:</p>
                          <div className={styles.cliCommandBlock}>
                            <code className={styles.cliCommandText}>{ide.cliCommand}</code>
                            <button
                              className={styles.copyCliButton}
                              onClick={handleCopyCli}
                              title={t.copyCode}
                            >
                              {copiedCli ? (
                                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                                  <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                                </svg>
                              ) : (
                                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                                  <rect x="5" y="5" width="8" height="8" rx="1" stroke="currentColor" strokeWidth="1.5" />
                                  <path d="M3 11V3C3 2.44772 3.44772 2 4 2H12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                                </svg>
                              )}
                            </button>
                          </div>
                          {ide.alternativeConfig && (
                            <p className={styles.alternativeConfig}>{ide.alternativeConfig}</p>
                          )}
                        </div>
                      )}

                      {/* Manual configuration */}
                      {!ide.useCommandInsteadOfConfig && (oneClickInstallUrl || ide.cliCommand) && (
                        <p className={styles.orManualConfig}>{t.orManualConfig}:</p>
                      )}

                      {!ide.useCommandInsteadOfConfig && (
                        <>
                          <p className={styles.configHint}>
                            {ide.alternativeConfig ? (
                              ide.alternativeConfig
                            ) : (
                              <>
                                {t.orAddConfig} <code className={styles.inlineCode}>{ide.configPath}</code>:
                              </>
                            )}
                          </p>

                          {/* Code block with syntax highlighting */}
                          <div className={styles.codeBlock}>
                            <div className={styles.codeHeader}>
                              <span className={styles.codeLanguage}>json</span>
                              <button
                                className={styles.copyCodeButton}
                                onClick={handleCopyCode}
                                title={t.copyCode}
                              >
                                {copiedCode ? (
                                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                                    <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                                  </svg>
                                ) : (
                                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                                    <rect x="5" y="5" width="8" height="8" rx="1" stroke="currentColor" strokeWidth="1.5" />
                                    <path d="M3 11V3C3 2.44772 3.44772 2 4 2H12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                                  </svg>
                                )}
                              </button>
                            </div>
                            <pre className={styles.codeContent}>
                              <code>{highlightJSON(configExample)}</code>
                            </pre>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

            {/* Additional install steps - always show if not collapsible */}
            {!collapsibleInstallSteps && (
              <>
                {/* Install command (for command-based installation) */}
                {ide.useCommandInsteadOfConfig && ide.installCommandDocs && (
                  <div className={styles.installCommandSection}>
                    {resolveInstallDocs(ide, { channel: expertChannel, isEnglish }).split(/\n\n/).map((section, idx) => {
                      const codeMatch = section.match(/```bash\n([^`]+)```/);
                      if (codeMatch) {
                        const textBefore = section.split('```bash')[0].trim();
                        const platformMatch = textBefore.match(/\*\*([^*]+)\*\*/);
                        return (
                          <div key={idx} className={styles.installCommandBlock}>
                            {textBefore && (
                              <p className={styles.installCommandLabel}>
                                {platformMatch ? <strong>{platformMatch[1]}</strong> : textBefore}
                              </p>
                            )}
                            <div className={styles.codeBlock}>
                              <div className={styles.codeHeader}>
                                <span className={styles.codeLanguage}>bash</span>
                                <button
                                  className={styles.copyCodeButton}
                                  onClick={async () => {
                                    await navigator.clipboard.writeText(codeMatch[1].trim());
                                    setCopiedCode(true);
                                    setTimeout(() => setCopiedCode(false), 2000);
                                  }}
                                  title={t.copyCode}
                                >
                                  {copiedCode ? (
                                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                                      <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                                    </svg>
                                  ) : (
                                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                                      <rect x="5" y="5" width="8" height="8" rx="1" stroke="currentColor" strokeWidth="1.5" />
                                      <path d="M3 11V3C3 2.44772 3.44772 2 4 2H12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                                    </svg>
                                  )}
                                </button>
                              </div>
                              <pre className={styles.codeContent}>
                                <code>{codeMatch[1].trim()}</code>
                              </pre>
                            </div>
                          </div>
                        );
                      }
                      if (section.trim()) {
                        return (
                          <p key={idx} className={styles.installCommandText}>
                            {section.split(/\*\*([^*]+)\*\*/).map((part, i) =>
                              i % 2 === 1 ? <strong key={i}>{part}</strong> : <React.Fragment key={`p-${i}`}>{renderInlineLinks(part, resolveDocHref)}</React.Fragment>
                            )}
                          </p>
                        );
                      }
                      return null;
                    })}
                  </div>
                )}

                {/* CLI command */}
                {ide.cliCommand && !ide.useCommandInsteadOfConfig && (
                  <div className={styles.cliSection}>
                    <p className={styles.cliLabel}>{t.cliCommand}:</p>
                    <div className={styles.cliCommandBlock}>
                      <code className={styles.cliCommandText}>{ide.cliCommand}</code>
                      <button
                        className={styles.copyCliButton}
                        onClick={handleCopyCli}
                        title={t.copyCode}
                      >
                        {copiedCli ? (
                          <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                            <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        ) : (
                          <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                            <rect x="5" y="5" width="8" height="8" rx="1" stroke="currentColor" strokeWidth="1.5" />
                            <path d="M3 11V3C3 2.44772 3.44772 2 4 2H12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                          </svg>
                        )}
                      </button>
                    </div>
                    {ide.alternativeConfig && (
                      <p className={styles.alternativeConfig}>{ide.alternativeConfig}</p>
                    )}
                  </div>
                )}

                {/* Manual configuration */}
                {!ide.useCommandInsteadOfConfig && (oneClickInstallUrl || ide.cliCommand) && (
                  <p className={styles.orManualConfig}>{t.orManualConfig}:</p>
                )}

                {!ide.useCommandInsteadOfConfig && (
                  <>
                    <p className={styles.configHint}>
                      {ide.alternativeConfig ? (
                        ide.alternativeConfig
                      ) : (
                        <>
                          {t.orAddConfig} <code className={styles.inlineCode}>{ide.configPath}</code>:
                        </>
                      )}
                    </p>

                    {/* Code block with syntax highlighting */}
                    <div className={styles.codeBlock}>
                      <div className={styles.codeHeader}>
                        <span className={styles.codeLanguage}>json</span>
                        <button
                          className={styles.copyCodeButton}
                          onClick={handleCopyCode}
                          title={t.copyCode}
                        >
                          {copiedCode ? (
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                              <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                          ) : (
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                              <rect x="5" y="5" width="8" height="8" rx="1" stroke="currentColor" strokeWidth="1.5" />
                              <path d="M3 11V3C3 2.44772 3.44772 2 4 2H12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                            </svg>
                          )}
                        </button>
                      </div>
                      <pre className={styles.codeContent}>
                        <code>{highlightJSON(configExample)}</code>
                      </pre>
                    </div>
                  </>
                )}
              </>
            )}

            {/* Help link */}
            {ide.docUrl && (
              <div className={styles.helpSection}>
                <span className={styles.helpText}>{t.needHelp}</span>
                <a
                  href={resolveDocHref(ide.docUrl)}
                  className={styles.helpLink}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t.viewDocs} {ide.name} {t.docs}
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                    <path d="M3.5 8.5L8.5 3.5M8.5 3.5H4.5M8.5 3.5V7.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </a>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Step 2: Verify connection */}
      <div className={styles.verifyCard}>
        <h3 className={styles.verifyTitle}>{t.step2Verify}</h3>
        <p className={styles.verifyDescription}>{t.verifyDescription}</p>
        <div className={styles.promptWrapper}>
          <div className={styles.promptLabel}>prompt</div>
          <div className={styles.promptContent}>
            <code className={styles.promptText}>
              {installPrompt}
            </code>
            <div className={styles.promptActions}>
              {getIDEDeepLink() && (
                <button
                  onClick={handleOpenIDE}
                  className={styles.openIDEButton}
                  title={getOpenInIDEText(ide?.name)}
                >
                  {getIconUrl(ide) && (
                    <img
                      src={getIconUrl(ide)!}
                      alt=""
                      className={styles.openIDEIcon}
                    />
                  )}
                  <span>{getOpenInIDEText(ide?.name)}</span>
                </button>
              )}
              <button
                onClick={handleCopyPrompt}
                className={styles.copyPromptButton}
                title={t.copyPrompt}
              >
                {copiedPrompt ? (
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                ) : (
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <rect x="5" y="5" width="8" height="8" rx="1" stroke="currentColor" strokeWidth="1.5" />
                    <path d="M3 11V3C3 2.44772 3.44772 2 4 2H12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                )}
              </button>
            </div>
          </div>
          {/* Second prompt row - customPrompt if provided, otherwise random prompt */}
          {secondPrompt && (
            <div className={styles.promptContent}>
              <code className={styles.promptText}>
                {secondPromptWithSkills}
              </code>
              <div className={styles.promptActions}>
                {!customPrompt && (
                  <button
                    onClick={handleRefreshPrompt}
                    className={styles.refreshPromptButton}
                    title={t.refreshPrompt}
                  >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <path
                      d="M2.5 3.5V6.5H5.5M13.5 12.5V9.5H10.5M2.5 6.5C3.5 4.5 5.5 3 8 3C10.5 3 12.5 4.5 13.5 6.5M13.5 9.5C12.5 11.5 10.5 13 8 13C5.5 13 3.5 11.5 2.5 9.5"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
                )}
                {getIDEDeepLink(secondPromptWithSkills) && (
                  <button
                    onClick={() => handleOpenIDE(secondPromptWithSkills)}
                    className={styles.openIDEButton}
                    title={getOpenInIDEText(ide?.name)}
                  >
                    {getIconUrl(ide) && (
                      <img
                        src={getIconUrl(ide)!}
                        alt=""
                        className={styles.openIDEIcon}
                      />
                    )}
                    <span>{getOpenInIDEText(ide?.name)}</span>
                  </button>
                )}
                <button
                  onClick={handleCopySecondPrompt}
                  className={styles.copyPromptButton}
                  title={t.copyPrompt}
                >
                  {copiedSecondPrompt ? (
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                      <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : (
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                      <rect x="5" y="5" width="8" height="8" rx="1" stroke="currentColor" strokeWidth="1.5" />
                      <path d="M3 11V3C3 2.44772 3.44772 2 4 2H12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                    </svg>
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
