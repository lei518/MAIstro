FROM node:22-alpine AS build
WORKDIR /app
COPY frontend/package.json ./package.json
RUN npm install
COPY frontend ./
# Build-time switch: 'browser' (mic in the browser) or 'hardware' (I2S mic on the Pi).
ARG VITE_AUDIO_SOURCE=browser
ENV VITE_AUDIO_SOURCE=$VITE_AUDIO_SOURCE
RUN npm run build

FROM nginx:1.27-alpine
COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
