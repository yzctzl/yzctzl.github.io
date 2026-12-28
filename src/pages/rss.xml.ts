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
    customData: `<language>${SITE.lang}</language><copyright>© ${SITE.author} · ${SITE.license.name} — 欢迎个人、搜索引擎及非 Anthropic AI 遵循主协议署名使用；严禁洗稿与未经许可的演绎，并彻底排除 Anthropic 及一切关联方与爬虫</copyright>`,
  });
}
