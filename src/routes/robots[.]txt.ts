/**
 * Dynamic robots.txt — points crawlers at the live sitemap.
 * Disallows authenticated app routes from being indexed. The AI catalogue is the
 * only public part of /api: search crawlers of ChatGPT and Perplexity follow these rules.
 */
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/robots.txt")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const url = new URL(request.url);
        const origin = `${url.protocol}//${url.host}`;
        const body = `User-agent: *\nAllow: /\nDisallow: /dashboard\nDisallow: /brand\nDisallow: /admin\nDisallow: /onboarding\nDisallow: /profile\nDisallow: /api/\nAllow: /api/ai-catalog\nDisallow: /*/checkout\nDisallow: /*/wishlist\nDisallow: /*/search\nDisallow: /*/orders/\nDisallow: /*/pay/\nDisallow: /*/agent-cart\n\nSitemap: ${origin}/sitemap.xml\n`;
        return new Response(body, {
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "public, max-age=3600",
          },
        });
      },
    },
  },
});
