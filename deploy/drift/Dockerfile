# The drift check's image: Node.js runs scripts/drift-check.ts, git fetches main and tofu
# plans it. The configuration comes from that fetch; the script is built in here.
FROM ghcr.io/opentofu/opentofu:1.13.11-minimal@sha256:e7cb7de7e0da44750e7023987ce7a9792c32965a538d21427dce33015fdb607e AS tofu

FROM node:24.23.0-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c
RUN apk add --no-cache git
COPY --from=tofu /usr/local/bin/tofu /usr/local/bin/tofu
WORKDIR /app
COPY package.json ./
COPY scripts ./scripts
USER node
CMD ["node", "scripts/drift-check.ts"]
