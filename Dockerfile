FROM node:22-bookworm-slim

WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev

COPY server ./

ENV HOST=0.0.0.0
ENV PORT=8796
EXPOSE 8796

VOLUME ["/app/server/data", "/app/server/models"]
CMD ["npm", "start"]
