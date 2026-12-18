FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN npm install --global pnpm@11.22.0
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY gateway.mjs ./
COPY gateway ./gateway
USER 10001:10001
EXPOSE 8080 8081
CMD ["node", "gateway.mjs"]
