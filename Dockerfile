FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY extensions/checkout-invoice-fields/package.json extensions/checkout-invoice-fields/package-lock.json extensions/checkout-invoice-fields/
COPY . .

RUN npm ci \
  && npx prisma generate \
  && npm run build

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

# Repair legacy invoice rows, sync tables, then serve. The Node process
# also starts the pending-invoice confirmation timer (see README).
CMD ["sh", "-c", "node --disable-warning=ExperimentalWarning scripts/prepare-invoice-db.mjs && npx prisma db push && npm run start"]
