# Railway (and any Docker host) build for MARQ.
# The Lovable/Cloudflare build is not affected: it does not use this file.

FROM node:22-bookworm-slim AS build
WORKDIR /app

# Client-side settings are baked into the browser bundle at build time.
# Railway passes service variables with the same names as build args.
ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_PUBLISHABLE_KEY
ARG VITE_PUBLIC_APP_URL
ARG VITE_MARQ_API_BASE
ARG VITE_MARQ_TENANT_ID
ARG VITE_MARQ_PUBLIC_KEY
ENV VITE_SUPABASE_URL=$VITE_SUPABASE_URL \
    VITE_SUPABASE_PUBLISHABLE_KEY=$VITE_SUPABASE_PUBLISHABLE_KEY \
    VITE_PUBLIC_APP_URL=$VITE_PUBLIC_APP_URL \
    VITE_MARQ_API_BASE=$VITE_MARQ_API_BASE \
    VITE_MARQ_TENANT_ID=$VITE_MARQ_TENANT_ID \
    VITE_MARQ_PUBLIC_KEY=$VITE_MARQ_PUBLIC_KEY \
    NITRO_PRESET=node-server

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000
COPY --from=build /app/.output ./.output
EXPOSE 3000
CMD ["node", ".output/server/index.mjs"]
