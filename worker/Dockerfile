FROM golang:1.24 AS build
WORKDIR /src
COPY go.mod go.sum main.go probes.go collector.go scheduler.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /pocket-worker .

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /pocket-worker /pocket-worker
USER 10001:10001
ENTRYPOINT ["/pocket-worker"]
