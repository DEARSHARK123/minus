FROM node:20-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

FROM node:20-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

USER nextjs
EXPOSE 3000
ENV PORT=3000
# SECURITY (Stitch Loop P0-2): this image binds 0.0.0.0, so the API is
# reachable from the LAN. MINUS_API_TOKEN is REQUIRED for non-localhost
# access: without it the API proxy answers 503 to every non-loopback
# request (fail closed), and the browser UI cannot log in. Set a strong
# token, e.g.:
#   docker run -e MINUS_API_TOKEN="$(openssl rand -hex 32)" -p 127.0.0.1:3000:3000 minus
# To expose the container on the LAN, keep MINUS_API_TOKEN set and use the
# login dialog (POST /api/auth/session) once per browser.
ENV HOSTNAME="0.0.0.0"
CMD ["node", "server.js"]
