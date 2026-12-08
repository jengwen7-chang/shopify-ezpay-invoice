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

# Creates tables on the configured database, then serves the built app.
CMD ["sh", "-c", "npx prisma db push && npm run start"]
