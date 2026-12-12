/**
 * 官网地址（Cloudflare Pages，长期有效、免备案；见 `apps/site/DEPLOY.md`）。
 *
 * 两处用途：
 *   1. 设置页「关于」里的入口（点一下交给系统浏览器）；
 *   2. **分享文本的落款**——分享出去的信息除了歌名，也要告诉收到的人去哪儿下。
 *
 * 只放这一个常量：换域名（或以后绑自定义域名）只改这里，别在别处再抄一份。
 */
export const SITE_URL = 'https://shuyin.pages.dev/'

/** 去掉 `https://` 和结尾斜杠，给「设置页副标题」这种窄位置用。 */
export const SITE_HOST = SITE_URL.replace(/^https?:\/\//, '').replace(/\/$/, '')
