FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c

ENV NODE_ENV=production RELAY_DATA_DIR=/app/var
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends util-linux \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /app/var \
  && chown node:node /app/var
COPY --chown=node:node package.json package-lock.json LICENSE ./
COPY --chown=node:node src ./src
USER node

# flock keeps the instance lock open and execs Node for clean signal delivery.
ENTRYPOINT ["flock", "-n", "-E", "75", "-F", "/app/var/instance.lock"]
CMD ["node", "--disable-warning=ExperimentalWarning", "src/service.cjs", "standalone"]
