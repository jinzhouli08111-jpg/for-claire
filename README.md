# For Claire · 学习小站

一个打开网址就能用的学习工具站，加上一路做出来的几个配套项目。

线上地址：**https://ljz-love-claire.asia**

---

## 网址上有什么

首页是一只张开双爪的小猫，六个功能分别落在它的肉垫上，鼠标移上去会浮出一张说明卡片。

| 功能 | 做什么 | 拿到什么 |
|---|---|---|
| **论文打磨** | 逐段改写：去掉 AI 味、把口语换成学术表达、补上段落之间的论证衔接 | 每一处改动都有「原句 → 改后」对照，最后给三份 A 级版本让你挑 |
| **AI 查重** | 把改前、改后两版摆在一起逐句比对 | 看出哪句只是换了说法、哪句真的降下来了，附一张重复率变化趋势图 |
| **AI 模板** | 说一句你要什么（比如「社团招新海报」）就直接出版式 | 海报、简历、通知、卡片、封面五类模板，可导出 PPT / PDF / Word |
| **智能 PPT** | 边聊边改：告诉它讲给谁听、要几页，先出大纲再排页面 | 每一页都能单独重做，最后导出可编辑的 `.pptx` |
| **思维导图** | 把笔记或大纲粘进去，自动长成树状图 | 拖拽就能调结构和节点，排版自动跟随，可导出图片 |
| **润色翻译** | 中英互译，译完再按中文或英文的表达习惯顺一遍 | 避免翻译腔（正在做，敬请期待） |

另有一个**草稿箱**（`/draft.html`），随手存半成品；首页右上角进去。

几点说明：

- **不用注册、不用装东西**，打开就能用。
- 模型调的是 DeepSeek，Key 只存在 Cloudflare 的 Secret 里，**不会出现在前端**。
- 论文内容只做转发，**不落库、不留存**。

---

## 界面

首页：一只张开双爪的小猫，六个功能分别落在肉垫上，鼠标移上去浮出说明卡片。

![首页](docs/screenshots/01-home.webp)

| 论文打磨 | AI 查重 |
|---|---|
| ![论文打磨](docs/screenshots/02-essay.webp) | ![AI 查重](docs/screenshots/03-check.webp) |

| AI 模板 | 智能 PPT |
|---|---|
| ![AI 模板](docs/screenshots/04-template.webp) | ![智能 PPT](docs/screenshots/05-ppt.webp) |

| 思维导图 | 草稿箱 |
|---|---|
| ![思维导图](docs/screenshots/06-mindmap.webp) | ![草稿箱](docs/screenshots/07-draft.webp) |

截图用 Edge 无头浏览器按 1440×1000 抓取，缩到 1200px 宽存成 WebP，七张合计约 220 KB。

---

## 仓库里有什么

| 目录 | 是什么 | 技术栈 |
|---|---|---|
| [`claire-essay-helper-web/`](claire-essay-helper-web/) | 主站：上面那六个功能 + 草稿箱 | 原生 HTML/CSS/JS + Cloudflare Workers |
| [`mindmap/`](mindmap/) | 独立的思维导图编辑器：拖拽建图、自动排版、导出 PNG / PDF / PPTX / DOCX | 原生 JS，零依赖 |
| [`academic-poster/`](academic-poster/) | 学术海报排版工具：内容一字不改，只重排版式，导出 PPT / PDF / Word | 原生 JS |
| [`projects/old_money_ppt169_20261028/`](projects/) | 一份 8 页 PPT 的 SVG 源文件与 16:9 导出成品（编辑杂志式排版） | SVG |
| [`cats/`](cats/) | 首页主视觉：张开双爪的小猫，六个功能入口的载体 | PNG / WebP |

另有独立仓库 [ppt-service](https://github.com/jinzhouli08111-jpg/ppt-service)：把 Python 的 SVG→PPTX 能力包成一个 HTTP 服务，供站点调用。

---

## 账号：邀请码 + 邮箱验证

站点是公开的，但写东西的地方要登录。这么设计不是为了拦人，是想让「我改到哪了」这件事能跨设备接上。

**进门的规则**

1. 用邀请码注册（邀请码在 D1 的 `invites` 表里，可以设次数和过期时间）。
2. 注册后往邮箱发一个 6 位验证码，15 分钟内有效；填对了才算开通，账号状态从 `pending` 变 `active`。
3. 登录失败 5 次锁 15 分钟，锁是按账号算的，换 IP 也绕不过去。
4. 忘记密码走邮件验证码重设，重设成功后其他设备的登录态一并失效。

**登录之后跟着账号走的三样东西**

| 数据 | 存在哪 | 接口 |
|---|---|---|
| 草稿（论文打磨记录） | `drafts` 表，正文整块存 JSON | `GET/POST/DELETE /api/drafts` |
| 收藏的模板 | `user_kv` 表，`key=favorites` | `GET/POST /api/kv?key=favorites` |
| AI 打磨历史 | `chats` 表，按 feature 分类 | `GET/POST /api/chats` |

没登录时这三样还是只存在 localStorage 里，行为跟以前完全一样；登录后才额外往云端推一份。合并策略是「按 id 去重、以更新时间新的为准」，所以本地和云端各改过也不会互相覆盖掉。

**安全上的几个选择**

- 密码用 PBKDF2-SHA256 存，60000 轮。免费版 Worker 单请求 CPU 只有 10 毫秒，轮数再高会超时，所以强度靠「5 次就锁」来补。轮数跟着每条账号存在 `pass_iter` 里，将来想提高不会让老密码失效。
- 会话只在库里存 token 的 SHA-256，泄库也冒充不了登录；Cookie 是 `HttpOnly` + `SameSite=Lax`，线上再加 `Secure`。
- 邀请码注册时不计数，**验证邮箱成功后才 +1** —— 防止有人拿一个码反复占坑。
- 写接口都校验同源 Origin，挡住跨站表单提交。

**邮件怎么发**

按优先级三级回退，谁的凭据在就用谁：

1. `EMAIL` 绑定（Cloudflare Email Routing）—— 免费计划只能发给已验证过的收件地址，要发给任何人得升 Workers Paid。
2. `RESEND_API_KEY` —— Resend 免费额度 100 封/天，够用。
3. 都没有时写进 D1 的 `outbox` 表 —— 本地调试直接查表拿验证码，不用真发信。

**后台**

账号表里 `role` 字段是 `user` 或 `admin`。把某人设成管理员：

```sql
UPDATE users SET role = 'admin' WHERE username = 'bigswan';
```

管理员登录后，右上角账号菜单会多一条「后台账号数据」，进 `/admin` 能看到：

- 八个数字：账号总数、已验证邮箱、本周新增、云草稿、打磨记录、邀请码数、邮件通道当前走哪一级
- 账号表：昵称 / 用户名、邮箱（带已验证标记）、角色、打磨记录数、草稿数、注册时间、最近登录
- 邀请码管理：列表、新建（码 / 备注 / 可用次数）、删除

接口是 `GET /api/admin/stats`、`GET /api/admin/users?q=&limit=`、`POST|DELETE /api/admin/invites`。没登录返回 401，登录了但不是管理员返回 403，页面会显示一张「这里不对你开放」的卡片，不会漏数据。

---

## 主站怎么跑

主站是「一个 Worker 装下整个网站」的结构：所有 HTML 页面在构建时被压成字符串塞进 `worker.js`，部署时只上传这一个文件。

```bash
cd claire-essay-helper-web

# 本地预览（需要一个 key.txt 放 DeepSeek Key）
node server.js          # → http://localhost:8787

# 改完页面后重新打包
node build.js

# 部署到 Cloudflare
npx wrangler deploy
```

### 第一次部署（带账号系统）

```bash
cd claire-essay-helper-web

# 1. 登录（浏览器会弹授权页）
npx wrangler login

# 2. 建数据库，把输出里的 database_id 抄进 wrangler.toml
npx wrangler d1 create for-claire

# 3. 建表（--remote 打到线上库，--local 打本地调试库）
npx wrangler d1 execute for-claire --remote --file=schema.sql

# 4. 放一个邀请码（想发给谁就多插几条）
npx wrangler d1 execute for-claire --remote \
  --command "INSERT INTO invites (code,note,max_uses,created_at) VALUES ('CLAIRE-2026','给 Claire',5,'2026-01-01T00:00:00Z')"

# 5. 密钥
npx wrangler secret put DEEPSEEK_API_KEY
npx wrangler secret put RESEND_API_KEY     # 可选：不发真邮件可以跳过

# 6. 上线
npx wrangler deploy
```

本地调试账号流程时，验证码不会真发信，直接查兜底信箱：

```bash
npx wrangler d1 execute for-claire --local \
  --command "SELECT to_addr, body FROM outbox ORDER BY created_at DESC LIMIT 1"
```

几个约定：

- **改页面只改 `*.html` 源文件**，`worker.js` 是 `build.js` 的产物，别手改。仓库里的 `worker.js` 是可直接部署的成品，但改了源码不重新构建，它就会是旧的。
- **`ds.css` 是全站设计系统**：颜色、字阶、间距、圆角、动效、通用组件都在这里，页面只引用 token。
- **换首页小猫图必须换文件名**（如 `cat-hero-v3.webp` → `cat-hero-v4.webp`）：图片响应头是 `immutable`，不换名浏览器会一直用缓存里的旧图。
- **首页六个肉垫热点是按颜色分割算出来的**：先找出每块粉色肉垫的像素重心，再换算成相对图片的百分比坐标。换猫之后必须重新算一遍，否则热点会飘。
- **`key.txt` 不进版本库**（已在 `.gitignore` 里）。线上的 Key 存在 Cloudflare 的 Secret 里。

---

## 设计基线

全站遵循一套固定的视觉规则，避免各页面各写各的：

- **字体**：Latin 用 Manrope（本地内嵌子集，不走 Google CDN），中文回落到苹方 / 微软雅黑。
- **主色**：`#16a34a`，深色 `#15803d`，底 `#f5f9f6`，墨色 `#1f2a23`。
- **字阶**：12 / 14 / 16 / 18 / 20 / 24 / 30 / 36 / 48 / 60 / 72。
- **间距**：0 / 2 / 4 / 8 / 12 / 16 / 24 / 32 / 40 / 48 / 64 / 80 / 96。
- **圆角**：2 / 4 / 6 / 8 / 12 / 16 / 24 / 999。
- **动效**：`cubic-bezier(0.22, 1, 0.36, 1)`，颜色过渡 300ms，位移过渡 500ms，只动 `transform` / `opacity`。
- **无障碍**：`:focus-visible` 焦点环、skip link、`prefers-reduced-motion` 降级、语义标签与 meta / og 完整。

首页有意保留两处「不合规则」的地方，是刻意为之：Georgia 斜体的品牌字、背景的双层径向光晕。

---

## 许可

个人项目，代码可参考，内容（尤其涉及个人的部分）请勿直接搬运。
