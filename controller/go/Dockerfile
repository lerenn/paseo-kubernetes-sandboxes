FROM golang:1.24-bookworm AS build
WORKDIR /src
COPY controller/go/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /paseo-gateway ./cmd/gateway

FROM scratch
COPY --from=build /paseo-gateway /paseo-gateway
USER 1000:1000
ENTRYPOINT ["/paseo-gateway"]
