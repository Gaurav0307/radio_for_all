FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    liquidsoap \
    ffmpeg \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /broadcast
COPY broadcast/radio.liq /broadcast/radio.liq

EXPOSE 8005
CMD ["liquidsoap", "/broadcast/radio.liq"]
