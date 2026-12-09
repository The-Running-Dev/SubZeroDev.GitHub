# The drift check's image: Node.js runs scripts/drift-check.ts, git fetches main and tofu
# plans it. The configuration comes from that fetch; the script is built in here.
FROM ghcr.io/opentofu/opentofu:1.13.11-minimal@sha256:e7cb7de7e0da44750e7023987ce7a9792c32965a538d21427dce33015fdb607e AS tofu

FROM node:24.23.0-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54
RUN apk add --no-cache git
COPY --from=tofu /usr/local/bin/tofu /usr/local/bin/tofu
WORKDIR /app
COPY package.json ./
COPY scripts ./scripts
USER node
CMD ["node", "scripts/drift-check.ts"]
