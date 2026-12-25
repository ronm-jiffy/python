FROM golang:1.23-alpine AS builder

RUN apk add --no-cache git
WORKDIR /src
RUN git clone --depth 1 https://github.com/jhead/phantom.git .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/phantom ./cmd

FROM alpine:3.21
RUN adduser -D -H -u 10001 phantom
COPY --from=builder /out/phantom /usr/local/bin/phantom
USER phantom
ENTRYPOINT ["/usr/local/bin/phantom"]
