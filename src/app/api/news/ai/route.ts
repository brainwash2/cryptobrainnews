import { NextRequest, NextResponse } from 'next/server';
import { generateText } from 'ai';
import { createGroq } from '@ai-sdk/groq';
import { getAllArticles } from '@/lib/articles';

export const revalidate = 300;
export const maxDuration = 60;

const FEED_URLS: Record<string, string> = {
  market: 'https://cointelegraph.com/rss',
  bitcoin: 'https://bitcoinmagazine.com/.rss/full/',
  ethereum: 'https://cointelegraph.com/rss/tag/ethereum',
  defi: 'https://thedefiant.io/feed',
  default: 'https://cointelegraph.com/rss',
};

interface RssItem {
  guid?: string;
  link: string;
  title: string;
  description: string;
}

function parseItems(xml: string, limit = 5): RssItem[] {
  const items: RssItem[] = [];
  const matches = [...xml.matchAll(/<item[^>]*>([\s\S]*?)<\/item>/gi)];

  for (const [, itemXml] of matches.slice(0, limit)) {
    const get = (tag: string) => {
      const cdata = itemXml.match(
        new RegExp(
          '<' + tag + '[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/' + tag + '>',
          'i'
        )
      );
      const plain = itemXml.match(
        new RegExp('<' + tag + '[^>]*>([^<]*)<\\/' + tag + '>', 'i')
      );
      const match = cdata || plain;
      return match ? match[1].trim() : '';
    };

    const link = get('link') || get('guid');
    const title = get('title');
    if (!title || !link) continue;

    items.push({
      guid: get('guid'),
      link,
      title,
      description: get('description'),
    });
  }

  return items;
}

async function getExistingWireFallback(category: string) {
  try {
    const all = await getAllArticles();
    const wire = all.filter((article) => article.source !== 'CryptoBrain');
    const matching =
      category === 'default'
        ? wire
        : wire.filter((article) =>
            article.categories.some(
              (item) => item.toLowerCase() === category.toLowerCase()
            )
          );
    const articles = (matching.length > 0 ? matching : wire).slice(0, 5);

    return articles.map((article) => ({
      id: article.id,
      title: article.title,
      url: article.url,
      summary: article.body,
      source: article.source || 'News Wire',
    }));
  } catch (error) {
    console.warn('[AI News] Could not load fallback headlines:', error);
    return [];
  }
}

async function processArticle(article: RssItem, groqModel: any, hasKey: boolean) {
  const cleanContext = article.description.replace(/<[^>]+>/g, '').slice(0, 500);
  const fallback = {
    id: article.guid || article.link,
    title: article.title,
    url: article.link,
    summary: cleanContext || 'Open the source to read the full story.',
    source: 'News Wire',
  };

  if (!hasKey) return fallback;

  try {
    const { text } = await generateText({
      model: groqModel,
      prompt: 'Summarise this crypto headline into 3 institutional bullets (max 8 words each). End with SENTIMENT: [Positive/Negative/Neutral].\nHeadline: "' +
        article.title +
        '"\nContext: "' +
        cleanContext +
        '"',
      maxRetries: 1,
      timeout: 10000,
    });

    const [bulletsRaw = '', sentimentRaw = 'Neutral'] = text.split('SENTIMENT:');
    const bullets = bulletsRaw
      .trim()
      .split('\n')
      .map((line) => line.replace(/^[•\-\d.]+\s*/, '').trim())
      .filter((line) => line.length > 2)
      .slice(0, 3);

    return {
      id: article.guid || article.link,
      title: article.title,
      url: article.link,
      bullets: bullets.length > 0 ? bullets : ['Market data updating…'],
      sentiment: sentimentRaw.trim().replace(/[.\s]/g, '') || 'Neutral',
    };
  } catch (error) {
    console.warn('[AI News] Summary generation failed:', error);
    return fallback;
  }
}

export async function GET(req: NextRequest) {
  const category = req.nextUrl.searchParams.get('category') || 'default';
  const feedUrl = FEED_URLS[category] || FEED_URLS.default;

  const groqKey = process.env.GROQ_API_KEY?.trim();
  const hasKey = Boolean(groqKey);
  const groq = hasKey ? createGroq({ apiKey: groqKey! }) : null;
  const model = hasKey ? groq!('llama-3.3-70b-versatile') : null;

  try {
    const rssRes = await fetch(feedUrl, {
      next: { revalidate: 300 },
      signal: AbortSignal.timeout(8000),
    });
    if (!rssRes.ok) throw new Error('RSS fetch failed with HTTP ' + rssRes.status);

    const xml = await rssRes.text();
    const rawArticles = parseItems(xml, 5);

    if (rawArticles.length === 0) {
      console.warn('[AI News] RSS feed returned no parseable articles; using cached wire headlines.');
      return NextResponse.json(await getExistingWireFallback(category));
    }

    const enriched = await Promise.all(
      rawArticles.map((article) => processArticle(article, model, hasKey))
    );

    return NextResponse.json(enriched);
  } catch (error) {
    console.warn('[AI News] RSS feed failed; using cached wire headlines:', error);
    return NextResponse.json(await getExistingWireFallback(category));
  }
}
