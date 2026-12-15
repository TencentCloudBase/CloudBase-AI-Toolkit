# Add AI IDE Support

## Function
Add support for a new AI IDE to the CloudBase AI Toolkit project.

## Trigger Condition
When user inputs `/add-aiide` or needs to add support for a new AI IDE

## Workflow

### Step 1: Create IDE-specific Configuration Files

Create the necessary configuration files for the new IDE:

- Create IDE-specific configuration files (e.g. `*.mcp.json`, `*.settings.json`, `*.toml`, or a rules file)
- Place machine config under `config/source/editor-config/files/` and rules / instructions under `config/source/editor-config/guides/`
- Ensure file naming follows the existing conventions
- **Skip this step when the client has no project-level config file** — marketplace, built-in-connector and CLI-plugin clients (WorkBuddy, 豆包, MiniMax Code, DeepSeek Harness, …) only need `doc/ide-setup/` plus the list updates

### Step 2: Fetch and Upload IDE Icon
Get the IDE icon from the official website and upload it to cloud storage:

#### 2.1 Use Browser Tools to Find Icon
1. **Navigate to IDE official website** using `browser_navigate`:
   - Open the IDE's official website (e.g., `https://ide-name.com`)
   
2. **Find favicon or logo**:
   - Use `browser_snapshot` to capture the page accessibility snapshot
   - Look for favicon links in the HTML (typically in `<link rel="icon">` or `<link rel="apple-touch-icon">`)
   - Check common favicon locations:
     - `/favicon.ico`
     - `/favicon.png`
     - `/apple-touch-icon.png`
     - `/logo.png` or `/logo.svg`
   
3. **Download the icon**:
   - Use a shell command to download the icon to a temporary local path (`downloadRemoteFile` was removed: `curl -L --fail -o /tmp/ide-icon.png "<url>"`, or `Invoke-WebRequest -Uri "<url>" -OutFile "C:\\tmp\\ide-icon.png"` on Windows)
   - Example: Download to `/tmp/ide-icon.png`
   - **Preferred formats**: PNG (for raster) or SVG (for vector)
   - **Recommended size**: 128x128px or larger for PNG, or SVG for scalability

#### 2.2 Upload Icon to Cloud Storage
1. **Upload to cloud storage** using `manageStorage` tool:
   ```typescript
   // Upload icon to cloud storage
   manageStorage({
     action: "upload",
     localPath: "/tmp/ide-icon.png", // Absolute path to downloaded icon
     cloudPath: "assets/ide-icons/new-ide.png", // Cloud storage path
     isDirectory: false
   })
   ```

2. **Get temporary URL** (optional, if needed immediately):
   - The upload response will include a temporary URL
   - Or use `queryStorage` with `action: "url"` to get a permanent download URL

3. **Use the cloud storage URL**:
   - Use the cloud storage URL in component configurations
   - Format: `https://your-env-id.tcb.qcloud.la/assets/ide-icons/new-ide.png`
   - Or use the temporary URL if it's a long-term asset

**Icon Format Guidelines**:
- **PNG**: Preferred for raster icons, minimum 128x128px, transparent background if possible
- **SVG**: Preferred for vector icons (scalable, smaller file size)
- **ICO**: Can be converted to PNG if needed
- **Apple Touch Icon**: Usually high quality, good choice if available

**Icon Source Priority**:
1. **lobe-icons repository**: Check first - if available, use `iconSlug` (no upload needed)
2. **Official website favicon/apple-touch-icon**: High quality, official branding
3. **GitHub repository**: Check if IDE has a GitHub repo with logo assets
4. **Documentation site**: Check IDE's documentation site for logo assets

**Alternative**: If the IDE has an icon in [lobe-icons](https://github.com/lobehub/lobe-icons), you can use `iconSlug` instead:
- Check if the icon exists in lobe-icons repository
- If available, use `iconSlug: "ide-name"` in component configuration
- This avoids the need to upload custom icons
- Common icon slugs: `cursor`, `claude`, `gemini`, `windsurf`, `cline`, `qwen`, etc.

### Step 3: Source Edits Only — No Hardlink Step

⚠️ **`scripts/fix-config-hardlinks.mjs` is deprecated** — running it prints a notice and exits 1.
Editor compatibility files are no longer hard-linked. Edit the source directories directly:

- `config/source/skills/`
- `config/source/guideline/`
- `config/source/editor-config/`

Generation and publication are enforced by CI. Run the pipeline by hand only when you need local
verification or an explicit external sync:

```bash
node scripts/sync-claude-skills-mirror.mjs   # only if skills changed
node scripts/build-compat-config.mjs
node scripts/sync-config.mjs
```

**Gate:** `compat-check.yml` triggers on `config/source/editor-config/**` (among others), so a new
editor config file requires a refreshed `compat-baseline.json`. Pure `doc/` + list changes do not
trigger it.

### Step 4: Create IDE Setup Documentation

Create `doc/ide-setup/{ide-name}.mdx` — copy the structure of `doc/ide-setup/_template.mdx`, or of a
recent sibling such as `kimi-code.mdx`:

- Front-matter-free `.mdx` with `import IDESelector` and `import RelatedResources`
- `## 前置条件` in a `<details>` block, then `<IDESelector defaultIDE="{ide-name}" />`
- Installation steps, `## 验证连接`, `## 常见问题`, and `<RelatedResources />` at the end
- Reference screenshots with relative paths: `![alt](./assets/{ide-name}-xxx.png)` (put the files in `doc/ide-setup/assets/`)
- Follow rule 7 for same-vendor products: **one page, one section per form** (e.g. desktop app + terminal CLI)

### Step 5: Update Documentation Lists and UI Components
Update AI IDE support lists in:
- `README.md` - Add to the "Supported AI IDEs" table, **pay attention to the detail column**
- `README.zh-CN.md`, `mcp/README.md`, `mcp/README.zh-CN.md` - Keep the support lists in sync
- `doc/ai-agent-plugins.mdx` - Add a `<TabItem>` when the client has its own plugin market
- `doc/sidebar.json` - Register the new page
- `doc/faq.md` - Add relevant FAQ entries if needed
- `doc/index.mdx` - **nothing to do**: the IDE grid there renders `<IDEIconGrid />`, which reads its own array

#### 5.1 Update IDESelector Component
Add the new IDE to `doc/components/IDESelector.tsx` in the `IDES` array:
```typescript
const IDES: IDE[] = [
  // ... existing IDEs
  {
    id: 'new-ide',
    name: 'New IDE',
    platform: 'Platform Type',
    configPath: '.new-ide/mcp.json',
    iconSlug: 'new-ide', // or iconUrl: 'https://...'
    docUrl: '/ai/cloudbase-ai-toolkit/ide-setup/new-ide',
    supportsProjectMCP: true, // or false
    verificationPrompt: '调用 MCP 工具下载 CloudBase AI 开发规则到当前项目，然后介绍CloudBase MCP 的所有功能',
    configExample: `{
  "mcpServers": {
    "cloudbase": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"],
      "env": {
        "INTEGRATION_IDE": "New IDE"
      }
    }
  }
}`,
    // Add other optional fields as needed:
    // cliCommand, alternativeConfig, installCommand, etc.
  },
];
```

**Required fields:**
- `id`: IDE identifier (lowercase, hyphen-separated)
- `name`: Display name
- `platform`: Platform description
- `configPath`: Configuration file path
- `configExample`: JSON configuration example with correct `INTEGRATION_IDE` value
- `docUrl`: Link to setup documentation

**Optional fields:**
- `iconSlug`: Icon slug for lobe-icons (if available)
- `iconUrl`: Direct icon URL (if iconSlug not available)
- `supportsProjectMCP`: Whether IDE supports project-level MCP
- `verificationPrompt`: Custom verification prompt
- `cliCommand`: CLI command for installation
- `alternativeConfig`: Alternative configuration description
- `installCommand`: Installation command
- `installCommandDocs`: Installation documentation
- `useCommandInsteadOfConfig`: Use command instead of config file
- `oneClickInstallUrl`: One-click install URL
- `oneClickInstallImage`: One-click install image URL

#### 5.2 Update IDEIconGrid Component
Add the new IDE to `doc/components/IDEIconGrid.tsx` in the `IDES` array:
```typescript
const IDES: IDE[] = [
  // ... existing IDEs
  {
    id: 'new-ide',
    name: 'New IDE',
    platform: 'Platform Type',
    iconSlug: 'new-ide', // or iconUrl: 'https://...'
    docUrl: '/ai/cloudbase-ai-toolkit/ide-setup/new-ide',
  },
];
```

**Note**: The `IDEIconGrid` component uses a simplified structure, only requiring:
- `id`: IDE identifier
- `name`: Display name
- `platform`: Platform description (for reference)
- `iconSlug` or `iconUrl`: Icon source
- `docUrl`: Link to setup documentation

### Step 6: Update IDE File Mappings in Code
Update IDE mappings in `mcp/src/tools/setup.ts`:

#### 6.1 Add to IDE_TYPES Array
Add the new IDE type to the `IDE_TYPES` constant array:
```typescript
const IDE_TYPES = [
  // ... existing types
  "new-ide", // New IDE type
] as const;
```

#### 6.2 Add to RAW_IDE_FILE_MAPPINGS
Add file mapping in `RAW_IDE_FILE_MAPPINGS` object:
```typescript
export const RAW_IDE_FILE_MAPPINGS: Record<string, IdeFileDescriptor[]> = {
  // ... existing mappings
  "new-ide": [
    { path: ".new-ide/rules/" },
    { path: ".new-ide/mcp.json", isMcpConfig: true },
  ],
};
```

#### 6.3 Add to IDE_DESCRIPTIONS
Add description in `IDE_DESCRIPTIONS` object:
```typescript
const IDE_DESCRIPTIONS: Record<string, string> = {
  // ... existing descriptions
  "new-ide": "New IDE AI Editor",
};
```

#### 6.4 Add to INTEGRATION_IDE_MAPPING
Add environment variable mapping in `INTEGRATION_IDE_MAPPING` object:
```typescript
const INTEGRATION_IDE_MAPPING: Record<string, string> = {
  // ... existing mappings
  "New IDE": "new-ide", // Map environment variable value to IDE type
};
```

**Note**: `ALL_IDE_FILES` is automatically calculated from `IDE_FILE_MAPPINGS`, so no manual update needed.

**Important**: Ensure the `INTEGRATION_IDE` value in `configExample` matches the value in `INTEGRATION_IDE_MAPPING` from Step 6.4.

### Step 7: Verify Documentation and Lists

- Every IDE list carries the new entry in the same relative position (see rule 6)
- `doc/sidebar.json` still parses, and the page appears exactly once
- Every image reference in the new page resolves to a real file under `doc/ide-setup/assets/`
- `.tsx` / `.js` edits are syntax-checked (e.g. `npx esbuild <file> --outfile=/dev/null`)
- No stale `config/` hardlink expectation is left in the diff

### Step 8: Test IDE-specific Download Functionality
Test the IDE-specific download feature:
- Test downloading templates with the new IDE type
- Verify that only relevant files are included
- Ensure the filtering logic works correctly
- Test that IDE selector and icon grid display the new IDE correctly

## Important Notes

1. **File Naming Conventions**: Follow existing naming patterns for consistency
2. **Directory Structure**: Maintain the same directory structure as other IDE configurations
3. **MCP Configuration**: If the IDE supports MCP, ensure `.mcp.json` is properly configured
4. **Documentation**: Always update all relevant documentation files
5. **Testing**: Thoroughly test the new IDE support before marking as complete
6. **⭐ Sorting Rule — 新增 IDE 放在 WorkBuddy 后面**：所有 IDE 列表（IDEIconGrid、IDESelector、AiIdeWall、_docsHome、ErrorCodeIDEButton 等）中，新增的 IDE 条目统一放在 `workbuddy` 条目之后、`zcode` 之前。这是 CloudBase 生态优先级排序（WorkBuddy > 合作伙伴 > 第三方）。**不要追加到列表末尾。**
   - 注：`ErrorCodeIDEButton` 的 `POPULAR_IDES` 是个 7 项的小集合（连 `workbuddy` 都没有），套不上这条排序 —— 要不要往里加，**单独判断**，别硬按「WorkBuddy 后」处理。
7. **⭐ 同一厂商的多个产品合写一篇文档**：CLI 与桌面端、编辑器与 App 这类同一厂商的多形态产品（例：Kimi Code + Kimi Work），`doc/ide-setup/` 下只建 **一篇** 文档（以主打产品命名，如 `kimi-code.mdx`），用二级标题分节（`## Kimi Code（终端 CLI）` / `## Kimi Work（桌面端）`），开头放一张对照表说明各形态的插件入口与 MCP 配置路径。
   - **文档首页列表（`_docsHome.js` 的 `HERO_AI_AGENTS`，即「打开 AI Agent」那排 IDE 图标）同一厂商只放一个条目**：用合并后的厂商名（如 `Kimi`）作为 `id`，`docUrl`/`href` 指向那唯一一篇文档。不要在这里把每个产品都展开成独立 chip（否则首页会显得重复）。
   - 其余 IDE 选择类组件（IDEIconGrid / IDESelector / AiIdeWall / ErrorCodeIDEButton）**仍保留各自的条目**（`setup.ts` 里也是各自的 IDE type，因为配置路径不同），但 `docUrl` / `href` **统一指向那唯一一篇文档**。
   - `sidebar.json` 只注册一篇。
   - 参考实现：`doc/ide-setup/kimi-code.mdx`。

8. **⭐ 品牌名简化 — 合作/集成内容用短名 `CloudBase`**：在 Kimi 这类合作伙伴集成的内容（配置文档、官网博客、首页文案）里，统一用短品牌名 **`CloudBase`**，不要写全称 **`CloudBase AI Toolkit`**。理由：合作语境下「CloudBase 是 Kimi 接入的平台」比「CloudBase AI Toolkit 是…」更自然、更短。该约定只针对合作/集成叙事内容；产品自身概述页、能力列表等仍以官方全称 `CloudBase AI Toolkit` 为准。
   - 参考实现：Kimi 博客标题 `CloudBase 现已成为 Kimi Code 与 Kimi Work 上的官方精选插件`（原 `CloudBase AI Toolkit 现已成为…` 已简化）。

### Step 9: Update cloudbase-docs (官网 + 文档站)

CloudBase-MCP 的 `doc/` 通过 CI 流水线同步到 `cloudbase-docs` 仓库，**两个目录都在流水线覆盖范围内**（`qcifile-sync-cloudbase-mcp.yml` + `scripts/sync-cloudbase-mcp-docs.sh`）：

| 目标 | 内容 | 谁产出 |
| --- | --- | --- |
| `docs/ai/cloudbase-ai-toolkit/` | 中文文档页 | 从 MCP `main` rsync |
| `i18n/en/docusaurus-plugin-content-docs/current/ai/cloudbase-ai-toolkit/` | 英文文档页 | **流水线跑 `/translate-mcp` 自动翻译** |

⚠️ **这两处都不要手写、也不要提交**：中文页会被 rsync 覆盖；手写的英文页会被翻译流水线覆盖（**英文文档页保留配图**，与博客「英文不配图」相反）。流水线产出在固定分支 `feature/update-mcp-doc`，**要等 MCP 仓的 PR 合并后才会跑**。

以下 5 处是 **cloudbase-docs 独有**、不在这两个目录里，必须手动更新：

| # | 文件 | 用途 | 排序规则 |
|---|------|------|----------|
| 1 | `src/pages/_docsHome.js` → `HERO_AI_AGENTS` | 文档首页「这样告诉 AI 使用 CloudBase / 打开 AI Agent」IDE 图标列表 | WorkBuddy 后 |
| 2 | `src/components/AiIdeWall/ides.js` → `AI_IDES` | 官网首页 / 开发者页 IDE 图标墙（AiIdeWall 组件，两处共用这一份数据） | WorkBuddy 后 |
| 3 | `src/pages/_websiteHomeCopy.js` → `aiToolkit.lead` | 官网 AI Toolkit 区块文案（中英双语 inline t()） | 文案加名称 |
| 4 | `src/pages/developers/index.js` → description | 开发者页 AI Toolkit 描述文案 | 文案加名称 |
| 5 | `src/data/integrations.json` → `items` | 集成中心页（`src/pages/integration-center.js`）的集成卡；`category: "3"` = AI 原生开发、`"1"` = 微信生态 | 追加到末尾即可（页面按 category 渲染） |

⚠️ **`ErrorCodeIDEButton` 不在改动面内**：`docs/.../components/ErrorCodeIDEButton.tsx` 与它的英文镜像里的 `POPULAR_IDES` 是一个**固定的 7 项精选集**（openclaw / cursor / codebuddy / github-copilot / claude-code / windsurf / cline），服务于文档页「遇到错误？使用 AI 工具排查」。这两个文件同样由文档同步流水线从本仓产出，**在 cloudbase-docs 侧手改会被覆盖**；确实需要调整时，改本仓 `doc/components/ErrorCodeIDEButton.tsx`，且只在对方确实属于该精选集时才加。

⚠️ **别改错组件**：`cloudbase-docs/src/components/IDESelector.tsx` 看着像 IDE 列表，但它**当前无任何引用**（历史遗留，比文档站那份还少 `zcode`/`codex-app`）。文档站真正渲染的是 `docs/ai/cloudbase-ai-toolkit/components/IDESelector.tsx`，由 `src/theme/TOC/index.js` 引用——那是 CI 从 MCP 仓同步的产物。

**操作流程：**
1. 在 CloudBase-MCP worktree 完成上述 Step 1-8
2. 切到 cloudbase-docs 仓库，编辑上述 5 处
3. 需要在本地预览文档页时，把改动过的 `doc/` 文件 cp 到 `docs/ai/cloudbase-ai-toolkit/`（**仅供本地预览，不要 commit**）
4. 先提 MCP 仓的 PR，合并后流水线才会生成文档站中文页与英文页；再提 cloudbase-docs 仓那条 MR

### Blog 链接规范（写博客时必看）

`cloudbase-docs` 的**官网配置**（`docusaurus.website.config.ts`）设了 `docs: false` 且 `onBrokenLinks: "throw"`。因此：

- ⚠️ **博客里引用文档站页面，必须用完整域名 `https://docs.cloudbase.net/ai/cloudbase-ai-toolkit/...`，不能写站内裸路径 `/ai/cloudbase-ai-toolkit/...`**。裸路径在官网构建时被当成不存在的站内路由 → 直接构建失败（参考实现踩坑：Kimi 博客初版用了 `/ai/...` 裸路径，构建直接 throw）。
- 现有 46 篇博客清一色用 `https://docs.cloudbase.net/...` 完整域名，照抄这个约定即可。
- 英文版里的 `https://docs.cloudbase.net/...` 会被 `src/clientModules/docsLinksLocalizer.js` 自动改写成 `https://docs.cloudbase.net/en/...`，无需手写 en 路径。
- 博客配图用 `static/img/blog/xxx.png`，Markdown 里写 `/img/blog/xxx.png`（静态资源，站内有效）。
- **验收博客 = 跑一次官网生产构建**：`yarn clear && NODE_OPTIONS=--max-old-space-size=8192 yarn docusaurus build --config docusaurus.website.config.ts --out-dir build-website`。`onBrokenLinks: "throw"` 会抓出所有断链；zh+en 两个 locale 都构建通过才算过。注意构建与文档站 dev 实例共用 `.docusaurus` 缓存，构建前先 kill 文档站实例、清缓存，避免互相污染。

### Step 10: Regenerate ide-support-grid.png (如需要)

`scripts/assets/ide-support-grid.png` 是 README 中引用的静态 IDE 网格图。新增 IDE 后需重新生成：

```bash
# 使用 Python PIL 从 icon URLs 生成网格图（脚本待补充）
# 或用 HTML 截图方式生成
# 当前为手工作业，后续应自动化
```

> ⚠️ 该图目前为手工制作，暂无自动化生成脚本。新增 IDE 后需手动重新排版导出 PNG。

## Example

```
/add-aiide I need to add support for "NewIDE" AI editor
→ Guide through all 10 steps to add complete IDE support
```

## Success Criteria

- [ ] IDE-specific configuration files created — **or explicitly not needed** (no project-level config for this client)
- [ ] IDE icon resolved: `iconSlug` verified against lobe-icons, or an icon uploaded to cloud storage
- [ ] IDE setup documentation created (`doc/ide-setup/{ide-name}.mdx` + assets)
- [ ] All documentation lists updated (README.md, README.zh-CN.md, mcp/README*.md, doc/faq.md, doc/ai-agent-plugins.mdx, doc/sidebar.json)
- [ ] UI components updated (IDESelector.tsx, IDEIconGrid.tsx) — **排序在 WorkBuddy 后**
- [ ] `IDESelector` 的 `defaultIDE` 与组件里的 `id` 一致；新增条目已登记 `CHANNEL_BY_ID`
- [ ] Code mappings updated when the client has a project-level config (IDE_TYPES, RAW_IDE_FILE_MAPPINGS, IDE_DESCRIPTIONS, INTEGRATION_IDE_MAPPING)
- [ ] `compat-baseline.json` refreshed **only if** a config source under `config/source/**` changed
- [ ] cloudbase-docs 独有文件已更新（_docsHome.js / AiIdeWall/ides.js / _websiteHomeCopy.js / developers/index.js / data/integrations.json）
- [ ] 文档站页面**没有**手动提交（中文页与英文页都由流水线产出）
- [ ] IDE-specific download functionality tested when applicable
- [ ] ide-support-grid.png 已重新生成（或确认待办）
