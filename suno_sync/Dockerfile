FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DATA_DIR=/data \
    TZ=UTC \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /opt/suno-sync

RUN apt-get update \
 && apt-get install -y --no-install-recommends tzdata ca-certificates ffmpeg pulseaudio-utils \
 && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
RUN python -m playwright install --with-deps chromium

COPY app ./app
COPY web ./web
COPY record_song.py wav_to_mp3.py local_run.py ./

RUN useradd --create-home --uid 1000 suno \
 && mkdir -p /data && chown suno:suno /data
USER suno

VOLUME ["/data"]
# 8080 = web player (serve), 8766 = one-time `auth-drive` step
EXPOSE 8080 8766

ENTRYPOINT ["python", "-m", "app"]
CMD ["run"]
