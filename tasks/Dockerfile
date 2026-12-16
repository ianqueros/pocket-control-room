FROM golang:1.24 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY images.go main.go markdown.go tasks.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /pocket-tasks .

FROM scratch
COPY --from=build /pocket-tasks /pocket-tasks
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["/pocket-tasks"]
