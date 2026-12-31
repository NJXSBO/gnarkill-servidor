FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
# v440: server.js exige accounts.js (e pg-store/memory-store);
# o Dockerfile antigo copiava so server.js e nao subia.
COPY server.js accounts.js pg-store.js memory-store.js kart-server.js ./
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
