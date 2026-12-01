FROM node:22-alpine
WORKDIR /app
COPY server.js .
# Version, colour and message are baked in so each image tag is a distinct release.
# The dashboard builds v1 and v2 on startup (dashboard/seed.js); by hand:
#   docker build --build-arg VERSION=2 --build-arg COLOR=#16a34a --build-arg "MESSAGE=The new release" -t switchboard-demo:2 demo-app
# APP_COLOR / APP_MESSAGE env vars still override these at deploy time.
ARG VERSION=1
ARG COLOR=#2563eb
ARG MESSAGE="The original release"
ENV PORT=3000 APP_VERSION=$VERSION APP_COLOR=$COLOR APP_MESSAGE=$MESSAGE
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=2s --retries=3 \
  CMD wget -qO- http://localhost:3000/health || exit 1
USER node
CMD ["node", "server.js"]
