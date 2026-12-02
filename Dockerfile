FROM node:22-slim
WORKDIR /app
COPY agent/package.json agent/package-lock.json agent/
RUN cd agent && npm ci
COPY agent agent
COPY web web
COPY evidence evidence
ENV PORT=8787 TENDERBOX_DATA=/data
WORKDIR /app/agent
CMD ["npx", "tsx", "src/server.ts"]
