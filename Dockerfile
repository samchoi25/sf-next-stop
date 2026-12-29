FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY package.json ./
COPY server ./server
COPY public ./public
# Bundle a timetable so cold starts are quick; the server refreshes it itself.
RUN node server/build-data.js && chown -R node:node data
USER node
EXPOSE 8080
CMD ["node", "server/index.js"]
