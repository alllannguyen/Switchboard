FROM node:22-alpine
WORKDIR /app
COPY server.js .
# Bake the version in so the image tag and the page agree:
#   docker build --build-arg VERSION=2 -t switchboard-demo:2 demo-app
ARG VERSION=1
ENV PORT=3000 APP_VERSION=$VERSION
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=2s --retries=3 \
  CMD wget -qO- http://localhost:3000/health || exit 1
USER node
CMD ["node", "server.js"]
