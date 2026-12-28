import rss from '@astrojs/rss';
import type { APIContext } from 'astro';
import { SITE } from '../site.config';
import { getAllPosts } from '../lib/posts';

export async function GET(context: APIContext) {
  const posts = await getAllPosts();
  return rss({
    title: SITE.title,
    description: SITE.bio,
    site: context.site || SITE.site,
    items: posts.map((post) => ({
      title: post.title,
      pubDate: post.date,
      description: post.description,
      link: `/posts/${post.slug}/`,
      categories: post.tags,
    })),
    customData: `<language>${SITE.lang}</language><copyright>© ${SITE.author} · ${SITE.license.name} — 欢迎署名转载与搜索引擎收录；严禁洗稿与未经许可的演绎，并彻底禁止 Anthropic 及一切关联方与爬虫抓取、训练或生成摘要与回答</copyright>`,
  });
}
